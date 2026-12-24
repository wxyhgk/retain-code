// The AgentStatus every port sees, and its emit: what an agent's state, sign-in, versions and
// updates add up to, and the sign-in commands the terminal offers.

import path from 'node:path'
import type {
  AgentAuthMethod,
  AgentState,
  AgentStatus,
  AgentUpdate,
  AgyIsolationInfo,
} from '@shared/agent-host'
import { signsInWithKeyOnly } from '@shared/agents'
import { agentColor } from '@shared/settings'
import type { AgentId } from '@shared/thread'
import { getEnv } from '../../../common/node/find-command'
import { type CommandLine, formatCommand, formatCommandForShell } from '../../../common/node/quote'
import { normalizeVersion } from '../../../common/node/versions'
import { agyVersionSupportsFork, agyVersionSupportsForkAtMessage } from '../acp/agy-fork'
import { DELEGATED_SIGN_IN } from '../acp/sign-in'
import {
  AGY_FILE_TOKEN_ENV,
  AGY_ISOLATION_MIN_VERSION,
  supportsAgyIsolation,
} from '../antigravity/antigravity-token'
import { type AgentDefinition, binaryProgramOf } from '../catalog'
import { claudeAuthMethods } from '../claude/connection'
import { preferredProtocol, protocolFor } from '../drivers'
import { t } from '../i18n'
import { takesSkills } from '../marketplace/skill-tools'
import { PI_SIGN_IN_METHOD } from '../pi/connection'
import type { AgentsFile, AgentUpdatesFile, RememberedInit } from '../storage'
import { ANTIGRAVITY_PLAN_SIGN_INS } from '../vendor-usage/antigravity'
import { GROK_CACHED_SIGN_IN } from '../vendor-usage/grok'
import { zcodeAuthMethods } from '../zcode/auth'
import type { AgentManagerDeps } from './deps'
import type { Harness } from './harness'
import { rememberedEntry, rememberedJson, updateEntry, updateJson } from './remembered'
import { handsOverPage } from './sign-in'
import type { Slot } from './slot'
import type { AgentCore } from './core'
import type { AgentParts } from './parts'
import { folderEnvOf } from '../catalog'

/** The commands a status offers to sign in with, which run in a terminal of Kettu's. */
function authCommandsIn(status: AgentStatus): string[] {
  return [
    ...status.authMethods.flatMap((method) => (method.command ? [method.command] : [])),
    ...(status.providers ?? []).flatMap((provider) =>
      provider.loginCommand ? [provider.loginCommand] : [],
    ),
    ...(status.isolation?.terminalCommand ? [status.isolation.terminalCommand] : []),
    ...(status.isolation
      ? Object.values(status.isolation.loginCommands).filter((cmd) => cmd.length > 0)
      : []),
  ]
}

/**
 * The harness's program as its page names it, which one picked in Settings replaces: a binary
 * harness's command, the user's CLI an SDK runs, an npm package's command, which is looked for on
 * PATH, or the package Kettu runs, which is not.
 */
function programOf(def: AgentDefinition): AgentStatus['program'] {
  const { launch } = def
  if (def.cli) return { command: def.cli.command, onPath: true }
  switch (launch.kind) {
    case 'binary':
      return { command: launch.command, onPath: true }
    case 'package':
      return launch.command
        ? { command: launch.command, onPath: true }
        : { command: launch.package, onPath: false }
    case 'uvx':
      return { command: launch.package, onPath: false }
    case 'node-script':
      return null
  }
}

/** A state detection gives a harness that cannot run, for the reason it found. */
export function unavailable(state: AgentState): boolean {
  return state === 'not-installed' || state === 'node-missing' || state === 'node-outdated'
}

/** 判断两个版本号文本是否指向同一版本（兼容前导 v/V 前缀与普通文本版本）。 */
function isSameVersionText(a: string, b: string): boolean {
  if (a === b) return true
  const na = normalizeVersion(a)
  const nb = normalizeVersion(b)
  return na !== null && nb !== null && na === nb
}

/**
 * 返回上一轮运行缓存的能力，供 Agent 尚未重新初始化时沿用：
 * - Agent 已禁用、已卸载或明确探测为不可用/未安装时，使旧缓存失效；
 * - 检测尚未完成、版本探测未完成/超时或暂时未知时，回退沿用历史 `initRecord` 能力缓存，避免导入列表闪烁；
 * - 仅当明确探测到与历史缓存不同的新版本号时，使旧缓存失效。
 */
function rememberedCapabilities(
  slot: Slot,
  options: { disabled: boolean; uninstalled: boolean },
): RememberedInit['capabilities'] | undefined {
  if (!slot.initRecord || options.disabled || options.uninstalled) return undefined
  const detection = slot.h.detection
  if (detection !== null && detection.state !== 'available') return undefined
  if (detection === null && unavailable(slot.state)) return undefined
  const available = detection?.state === 'available' ? detection : null
  const adapter = available?.adapter ?? null
  // 托管 npm adapter 尚未安装且无可用启动 spec 或用户 CLI 时，视为未安装，旧缓存失效。
  if (adapter && !adapter.current && !adapter.fallback && !available?.spec && !available?.cli) {
    return undefined
  }
  // 有托管 adapter 时以 adapter 版本为准；否则依次回退至已探测 CLI 版本、后台 binary `--version` 或发布版本。
  const version = adapter
    ? ((adapter.current ?? adapter.fallback)?.version ?? null)
    : (available?.cli?.version ?? slot.h.binaryVersion ?? available?.release?.version ?? null)
  if (!version) return slot.initRecord.capabilities
  return isSameVersionText(slot.initRecord.version, version)
    ? slot.initRecord.capabilities
    : undefined
}

/** Whether two updates name the same adapter and CLI versions. */
function sameUpdate(a: AgentUpdate | null, b: AgentUpdate | null): boolean {
  return !!a && !!b && a.adapterVersion === b.adapterVersion && a.cliVersion === b.cliVersion
}

export class AgentStatuses {
  private lastAuthCommands = '[]'
  private authCommandsCheck: NodeJS.Immediate | null = null
  /** The update command for each harness's user program, and what it was worked out for. */
  private readonly cliCommands = new Map<Harness, string>()
  private readonly cliCommandKeys = new Map<Harness, string>()

  constructor(
    private readonly deps: AgentManagerDeps,
    private readonly core: AgentCore,
    private readonly parts: Pick<
      AgentParts,
      | 'installs'
      | 'launch'
      | 'limits'
      | 'roster'
      | 'signIn'
      | 'tasks'
      | 'updateChecks'
      | 'updates'
      | 'versions'
    >,
  ) {}

  status(agentId: AgentId): AgentStatus {
    const slot = this.core.slot(agentId)
    const { h } = slot
    const officialDisabled = this.parts.limits.isOfficialDisabled(slot.id)
    // Signed in with an API key or a cloud project, an Antigravity agent has no plan to read.
    const consoleSignIn =
      slot.def.id === 'antigravity' &&
      slot.signInMethod !== null &&
      !ANTIGRAVITY_PLAN_SIGN_INS.includes(slot.signInMethod)
    const limitsReason = consoleSignIn ? 'console-managed' : slot.def.limitsReason
    const platform = this.deps.platform
    const display = this.parts.roster.display(slot)
    const init = slot.init
    const config = this.parts.roster.configIn(slot, this.deps.env.agentEnv(agentId))
    const active = this.parts.roster.running(slot) ? slot.launchConfig : null
    // The sign-in runs in a terminal without the folder, so its command carries the one in use.
    const signInFolder = (active ?? config)?.chosen
    const folderEnv: Record<string, string> = signInFolder
      ? folderEnvOf(slot.def, signInFolder)
      : {}
    const folderArgs = this.parts.roster.folderArgs(slot)
    if (folderArgs.length > 0) Object.assign(folderEnv, slot.def.addedEnv)
    // An added agent that signs in only with its key offers none of the agent's own methods.
    const declared = signsInWithKeyOnly(agentId) ? [] : (init?.authMethods ?? [])
    // Mistral Vibe offers its browser sign-in twice, under one name, once the client takes its page.
    const delegates = declared.some((method) => method.id === DELEGATED_SIGN_IN)
    const shown = declared.filter(
      (method) =>
        (!delegates || method.id !== 'browser-auth') &&
        !(slot.def.id === 'grok' && method.id === GROK_CACHED_SIGN_IN) &&
        // glm-acp-agent's `z-ai-api-key` authenticate() is a no-op and `z_ai_api_key` is handled
        // directly through GLM's credentials.json API key row and `--setup` terminal command.
        !(slot.def.id === 'glm' && (method.id === 'z-ai-api-key' || method.id === 'z_ai_api_key')),
    )
    const authMethods: AgentAuthMethod[] = shown.map((method) => ({
      id: method.id,
      // Grok names its browser sign-in just "Grok"; its description says what the button does.
      name: slot.def.id === 'grok' && method.description ? method.description : method.name,
      ...(method.description ? { description: method.description } : {}),
      type: method.type,
      ...(method.type === 'agent' && handsOverPage(slot.def, method.id) ? { delegated: true } : {}),
      ...(method.type === 'env' && method.envVars
        ? {
            envVars: method.envVars.map((variable) => ({
              ...variable,
              set: this.deps.envKeyIsSet?.(agentId, variable.name) ?? false,
            })),
          }
        : {}),
      ...(method.type === 'terminal'
        ? { command: this.parts.signIn.signInCommand(slot, display, method, folderEnv, folderArgs) }
        : {}),
    }))
    const { keySignIn, terminalSignIn } = slot.def
    if (keySignIn) {
      const method = authMethods.find((item) => item.id === keySignIn.method)
      if (method) {
        method.type = 'env'
        method.envVars = [
          {
            name: keySignIn.variable,
            optional: false,
            set: this.deps.envKeyIsSet?.(agentId, keySignIn.variable) ?? false,
          },
        ]
      }
    }
    if (terminalSignIn && this.core.has(agentId)) {
      const replaced = authMethods.filter((item) => terminalSignIn.replaces.includes(item.id))
      // agy 1.5.9 declares its terminal sign-in itself to a client that runs one; it goes first.
      const own = authMethods.find((item) => item.type === 'terminal')
      const kept = authMethods.filter((item) => !replaced.includes(item) && item !== own)
      // The program's own sign-in takes no folder flag, so an agent with a folder of its own would
      // sign the default agent in; such an agent signs in only through the one its launch declares.
      const terminalShell = this.parts.signIn.terminalShellKind()
      const terminal: AgentAuthMethod | null =
        own ??
        (replaced.length > 0 && folderArgs.length === 0
          ? {
              id: `${slot.def.id}-terminal-login`,
              name: replaced.map((item) => item.name).join(' / '),
              type: 'terminal',
              command: formatCommand({ ...display, args: [] }, platform, terminalShell),
            }
          : null)
      authMethods.splice(0, authMethods.length, ...(terminal ? [terminal] : []), ...kept)
    }
    const terminalShell = this.parts.signIn.terminalShellKind()
    if (
      slot.def.terminalLogins &&
      this.core.has(agentId) &&
      !signsInWithKeyOnly(agentId) &&
      h.detection?.state === 'available'
    ) {
      const logins: AgentAuthMethod[] = slot.def.terminalLogins
        .filter((login) => !authMethods.some((item) => item.id === login.id))
        .map((login) => ({
          id: login.id,
          name: t(login.name),
          description: t(login.description),
          type: 'terminal',
          command: formatCommand(
            {
              command: display.command,
              args: [...login.args],
              env: { ...display.env, ...folderEnv },
            },
            platform,
            terminalShell,
          ),
        }))
      authMethods.unshift(...logins)
    }
    if (
      slot.def.id === 'claude-code' &&
      this.core.has(agentId) &&
      !signsInWithKeyOnly(agentId) &&
      authMethods.length === 0 &&
      h.detection?.state === 'available'
    ) {
      // Expose terminal login before Claude's SDK connection initializes (including right after
      // native binary installation when the SDK package has not been downloaded yet).
      const env = this.deps.env.agentEnv(agentId)
      const cliVar = slot.def.cli?.variable
      const cliCommand =
        (this.parts.roster.running(slot) ? slot.launchSpec?.cli : null)?.trim() ||
        h.detection.spec?.cli?.trim() ||
        h.detection.cli?.path?.trim() ||
        (cliVar ? getEnv(env, cliVar, platform)?.trim() : undefined) ||
        slot.def.cli?.command ||
        'claude'
      for (const method of claudeAuthMethods(env, cliCommand, platform)) {
        authMethods.push({
          id: method.id,
          name: method.name,
          ...(method.description ? { description: method.description } : {}),
          type: method.type,
          ...(method.type === 'terminal'
            ? {
                command: this.parts.signIn.signInCommand(
                  slot,
                  display,
                  method,
                  folderEnv,
                  folderArgs,
                ),
              }
            : {}),
        })
      }
    }
    if (slot.def.id === 'gemini' && this.core.has(agentId) && authMethods.length === 0) {
      const launched = slot.def.launch.kind === 'package' ? (slot.def.launch.args ?? []) : []
      authMethods.push(
        {
          id: 'gemini-terminal-login',
          name: t('agent.signIn.terminal'),
          type: 'terminal',
          command: formatCommand(
            { ...display, args: display.args.slice(0, display.args.length - launched.length) },
            platform,
            terminalShell,
          ),
        },
        {
          id: 'gemini-api-key',
          name: 'Gemini API Key',
          type: 'env',
          envVars: [
            {
              name: 'GEMINI_API_KEY',
              optional: false,
              set: this.deps.envKeyIsSet?.(agentId, 'GEMINI_API_KEY') ?? false,
            },
          ],
        },
      )
    }
    if (slot.def.id === 'qwen' && this.core.has(agentId)) {
      // Kettu's own copy runs as node and its script, which stays; only the launch words go.
      const launched = slot.def.launch.kind === 'package' ? (slot.def.launch.args ?? []) : []
      authMethods.push({
        id: 'qwen-terminal-login',
        name: t('agent.signIn.subscription'),
        type: 'terminal',
        command: formatCommand(
          { ...display, args: display.args.slice(0, display.args.length - launched.length) },
          platform,
          terminalShell,
        ),
      })
    }
    if (slot.def.id === 'grok' && this.core.has(agentId)) {
      // Its browser sign-in opens on this computer; a device code also signs in from elsewhere.
      const launched = slot.def.launch.kind === 'package' ? (slot.def.launch.args ?? []) : []
      authMethods.push({
        id: 'grok-device-login',
        name: t('agent.signIn.deviceCode'),
        type: 'terminal',
        command: formatCommand(
          {
            ...display,
            args: [
              ...display.args.slice(0, display.args.length - launched.length),
              'login',
              '--device-auth',
            ],
          },
          platform,
          terminalShell,
        ),
      })
    }
    if (slot.def.id === 'cursor' && this.core.has(agentId)) {
      // Its own method only uses a sign-in made with its CLI, which runs in a terminal.
      authMethods.push({
        id: 'cursor-terminal-login',
        name: t('agent.signIn.terminal'),
        type: 'terminal',
        command: formatCommand(
          { ...display, args: [...display.args.filter((arg) => arg !== 'acp'), 'login'] },
          platform,
          terminalShell,
        ),
      })
    }
    if (slot.def.id === 'kilo') {
      const method = authMethods.find((item) => item.type === 'terminal')
      if (method) {
        method.command = formatCommand(
          { ...display, args: ['auth', 'login'] },
          platform,
          terminalShell,
        )
      }
    }
    if (slot.def.id === 'opencode' && this.core.has(agentId)) {
      authMethods.push({
        id: 'opencode-login',
        name: 'OpenCode login',
        type: 'terminal',
        command: formatCommand({ ...display, args: ['auth', 'login'] }, platform, terminalShell),
      })
    }
    if (slot.def.id === 'glm' && this.core.has(agentId)) {
      // Offer `--setup` in a terminal once an executable launch spec is available; always offer the
      // Settings API key entry so sessions and Settings › Agents work even before first install.
      const runnable =
        h.detection?.state === 'available' &&
        (h.detection.spec !== null || this.parts.roster.running(slot))
      if (runnable) {
        authMethods.push({
          id: 'glm-setup',
          name: t('glm.auth.setup'),
          description: t('glm.auth.setupDescription'),
          type: 'terminal',
          command: formatCommand(
            { ...display, args: [...display.args, '--setup'] },
            platform,
            terminalShell,
          ),
        })
      }
      authMethods.push({
        id: 'glm-api-key',
        name: t('glm.auth.apiKey'),
        description: t('glm.auth.apiKeyDescription'),
        type: 'env',
        envVars: [],
      })
    }
    if (slot.def.id === 'zcode' && this.core.has(agentId) && authMethods.length === 0) {
      // 未启动连接前也提前暴露托管 OAuth（Z.AI / BigModel）与终端回退命令，便于在设置页直接一键登录。
      const runnable =
        h.detection?.state === 'available' &&
        (h.detection.spec !== null || this.parts.roster.running(slot))
      if (runnable) {
        for (const method of zcodeAuthMethods()) {
          authMethods.push({
            id: method.id,
            name: method.name,
            ...(method.description ? { description: method.description } : {}),
            type: method.type,
            ...(method.type === 'agent' && handsOverPage(slot.def, method.id)
              ? { delegated: true }
              : {}),
            ...(method.type === 'terminal'
              ? {
                  command: this.parts.signIn.signInCommand(
                    slot,
                    display,
                    method,
                    folderEnv,
                    folderArgs,
                  ),
                }
              : {}),
          })
        }
      }
    }
    if (
      slot.def.id === 'pi' &&
      this.core.has(agentId) &&
      !authMethods.some((method) => method.type === 'terminal')
    ) {
      // 未启动连接前也提前暴露终端配置入口，避免 slot.init 为空时设置页和会话页的登录/添加厂商按钮消失。
      const runnable =
        h.detection?.state === 'available' &&
        (h.detection.spec !== null || this.parts.roster.running(slot))
      if (runnable) {
        authMethods.push({
          id: PI_SIGN_IN_METHOD,
          name: t('pi.auth.terminal'),
          description: t('pi.auth.terminalDescription'),
          type: 'terminal',
          command: formatCommand(
            {
              command: display.command,
              args: [],
              env: { ...display.env, ...folderEnv },
            },
            platform,
            terminalShell,
          ),
        })
      }
    }
    const harnessSettings = this.deps.settings().agents[slot.def.id]
    const disabled = this.core.isDisabled(agentId)
    const uninstalled = harnessSettings?.uninstalled === true
    const capabilities =
      init?.capabilities ?? rememberedCapabilities(slot, { disabled, uninstalled })
    const { launch } = slot.def
    const detection = h.detection
    const adapter = detection?.state === 'available' ? detection.adapter : null
    const update = this.parts.versions.updateOf(h)
    const installed = detection?.state === 'available' ? detection.release : undefined
    const color = slot.added ? agentColor(this.deps.settings().addedAgents, slot.id) : null
    const cliVersion = this.parts.versions.cliUpdateVersion(h)
    const cliCommand = cliVersion ? (this.cliCommands.get(h) ?? null) : null
    const own = this.parts.versions.ownProgram(h, init?.version ?? null)
    const replaces = this.parts.versions.replacesInstall(h)
    const program = programOf(slot.def)
    const cliCommandName =
      slot.def.cli?.command ?? own?.command ?? (replaces ? program?.command : undefined)
    const unused = detection?.unused
    const resolvedVersion =
      (this.parts.roster.running(slot) ? init?.version : null) ??
      detection?.cli?.version ??
      h.binaryVersion ??
      init?.version ??
      installed?.version ??
      null
    const protocolVersion =
      resolvedVersion ??
      (launch.kind === 'package'
        ? ((adapter?.current ?? adapter?.fallback)?.version ??
          (detection?.state === 'available' ? (detection.spec?.version ?? null) : null))
        : null)
    const activeProtocol = protocolFor(
      slot.def,
      this.deps,
      slot.protocol ??
        preferredProtocol(
          slot.def,
          protocolVersion,
          this.parts.versions.programRule(h),
          slot.preferredFailed,
        ),
    )
    const reportedProtocol =
      slot.protocol !== null ||
      this.deps.protocols?.[slot.def.id] !== undefined ||
      !slot.def.preferred ||
      protocolVersion !== null
        ? activeProtocol
        : null
    const agyOwnHome = slot.def.id === 'antigravity' ? this.core.ownHome(slot) : null
    const isolation: AgyIsolationInfo | undefined =
      slot.def.id === 'antigravity'
        ? (() => {
            const p = platform === 'win32' ? path.win32 : path.posix
            const loginLine: CommandLine = {
              command: display.command,
              args: [
                'acp',
                '--login',
                ...(agyOwnHome ? ['--gemini-dir', p.join(agyOwnHome, '.gemini')] : []),
              ],
              ...(agyOwnHome ? { env: { [AGY_FILE_TOKEN_ENV]: '1' } } : {}),
            }
            const terminalCommand = agyOwnHome
              ? formatCommand(
                  {
                    command: display.command,
                    args: [],
                    env: {
                      [AGY_FILE_TOKEN_ENV]: '1',
                      ...(platform === 'win32'
                        ? { USERPROFILE: agyOwnHome }
                        : { HOME: agyOwnHome }),
                    },
                  },
                  platform,
                  terminalShell,
                )
              : null
            return {
              mode: agyOwnHome ? 'file' : 'keychain',
              supported: resolvedVersion === null ? true : supportsAgyIsolation(resolvedVersion),
              minVersion: AGY_ISOLATION_MIN_VERSION,
              sharedConfig: slot.added?.sharedConfig === true,
              tokenPresent: agyOwnHome ? slot.agyTokenPresent : slot.signIn === 'signed-in',
              terminalCommand,
              loginCommands: {
                posix: formatCommandForShell(loginLine, 'posix'),
                powershell: formatCommandForShell(loginLine, 'powershell'),
                cmd: formatCommandForShell(loginLine, 'cmd'),
              },
            }
          })()
        : undefined
    const forkSession =
      capabilities !== undefined
        ? (capabilities.forkSession ?? false)
        : slot.def.id === 'antigravity' && agyVersionSupportsFork(resolvedVersion)
    const forkAtMessage =
      capabilities !== undefined
        ? (capabilities.forkAtMessage ?? false)
        : slot.def.id === 'antigravity' && agyVersionSupportsForkAtMessage(resolvedVersion)
    // Keep fallback enabled on Antigravity so cached pre-1.5.28 replies without messageId still fork.
    const forkAtMessageFallback = slot.def.id === 'antigravity' && forkSession
    const rewind =
      init?.capabilities !== undefined
        ? init.capabilities.rewind === true
        : (capabilities?.rewind ?? false) ||
          (slot.def.id === 'antigravity' &&
            forkAtMessage &&
            agyVersionSupportsForkAtMessage(resolvedVersion))
    return {
      id: slot.id,
      name: slot.name,
      harnessId: slot.def.id,
      harnessName: slot.def.name,
      isDefault: !slot.added,
      registered: this.core.has(agentId),
      uninstalled,
      uninstallCommand: slot.added
        ? null
        : (this.parts.installs.programUninstall(h)?.command ?? null),
      hidden: !slot.added && harnessSettings?.hidden === true,
      disabled,
      ...(color ? { color } : {}),
      apiKey:
        slot.def.id === 'deepseek' || slot.def.id === 'codebuddy' || slot.def.id === 'glm'
          ? { set: slot.apiKey, providers: false }
          : null,
      state: slot.state,
      // A running process reports the version it started on; once stopped, the binary's current
      // version on disk takes over so external upgrades show without waiting for another start.
      // Kettu's own install names its release when the program reports no version of its own.
      version: resolvedVersion,
      // None runs while the user's own program runs in its place.
      package:
        launch.kind === 'package' && !replaces
          ? {
              name: launch.package,
              version:
                (adapter?.current ?? adapter?.fallback)?.version ??
                this.parts.versions.versionChoice(h)?.wanted ??
                '',
              // An install below the floor runs too, when the floor cannot be installed.
              installed: !!(adapter?.current ?? adapter?.fallback),
              ...(launch.library ? { isSdk: true as const } : {}),
            }
          : null,
      release: installed
        ? { version: installed.version, registry: this.parts.versions.release(h) !== null }
        : null,
      signIn: slot.signIn,
      ...(slot.credentialExpired ? { credentialExpired: true } : {}),
      ...(this.parts.signIn.canClearCredentials(slot) ? { canClearCredentials: true } : {}),
      authMethods,
      canLogout:
        (capabilities?.logout ?? false) ||
        (agyOwnHome !== null && slot.agyTokenPresent) ||
        (slot.def.id === 'zcode' &&
          slot.signIn === 'signed-in' &&
          h.detection?.state === 'available'),
      account: slot.account,
      ...(slot.def.id === 'opencode'
        ? {
            providers: officialDisabled
              ? slot.providers.map((provider) =>
                  provider.usage !== null ? { ...provider, usage: null } : provider,
                )
              : slot.providers,
            providersError: officialDisabled ? null : slot.providersError,
          }
        : {}),
      ...(slot.def.id === 'pi' ? { modelProviders: slot.modelProviders } : {}),
      ...(slot.def.id === 'deepseek' ? { balance: officialDisabled ? null : slot.balance } : {}),
      ...(!officialDisabled && slot.balances.length ? { balances: slot.balances } : {}),
      ...(limitsReason ? { limitsReason } : {}),
      ...(officialDisabled ? { officialDisabled: true } : {}),
      ...(this.parts.limits.hasUsableBoundProvider(slot.id) ? { hasUsableProvider: true } : {}),
      // An agent in a folder of its own keeps its sign-in and sessions apart from the vendor's apps.
      ...(slot.def.id === 'antigravity' && isolation ? { isolation } : {}),
      ...(slot.added && (slot.def.id === 'claude-code' || slot.def.id === 'codex')
        ? { sharedHome: slot.added.sharedConfig === true }
        : {}),
      ...(slot.def.sharesSignIn &&
      !(this.core.ownHome(slot) ?? (slot.def.id === 'zcode' ? this.core.chosenFolder(slot) : null))
        ? { sharesSignIn: true }
        : {}),
      ...(slot.def.movedAccounts
        ? {
            movedAccounts: {
              to: slot.def.movedAccounts.to,
              audience: t(slot.def.movedAccounts.audience),
              refused: slot.accountRefused,
            },
          }
        : {}),
      limits: officialDisabled ? [] : [...slot.limits.values()],
      ...(!officialDisabled && slot.limitsError ? { limitsError: slot.limitsError } : {}),
      ...(!officialDisabled && slot.limitsError && slot.limitsErrorAction
        ? { limitsErrorAction: slot.limitsErrorAction }
        : {}),
      ...(!officialDisabled && slot.resets ? { resets: slot.resets } : {}),
      ...(!officialDisabled && slot.resetsError ? { resetsError: slot.resetsError } : {}),
      detail: slot.detail ?? h.adapterNote,
      reason:
        unavailable(slot.state) && detection?.state !== 'available' ? detection?.reason : null,
      installNotice: slot.def.install.notice ? t(slot.def.install.notice) : null,
      installUrl: unavailable(slot.state) ? slot.def.install.url : null,
      progress:
        slot.state === 'starting' || slot.state === 'installing' ? slot.progress.lastLines(5) : [],
      launchCommand: formatCommand(display, platform),
      protocol: reportedProtocol,
      binaryOverride: harnessSettings?.binaryPath ?? null,
      binaryCommand: launch.kind === 'binary' ? launch.command : null,
      program,
      unusedProgram:
        unused && program
          ? {
              command: program.command,
              path: unused.installed.path,
              version: unused.installed.version,
              why: unused.why,
            }
          : null,
      binaryPath:
        launch.kind === 'binary' && detection?.state === 'available'
          ? binaryProgramOf(slot.def, detection)
          : null,
      update,
      updateCheckedAt: this.parts.versions.checkedAt(h),
      automatic: this.parts.versions.automaticStatus(h),
      versionWarning: this.parts.versions.versionWarning(h),
      failedVersion: h.failed
        ? {
            version: h.failed.version,
            reason: h.failed.reason,
            runs: this.parts.versions.ownVersion(h),
          }
        : null,
      // Skipped when every update on offer was dismissed: Kettu's package's and the CLI's.
      updateSkipped:
        (!update || sameUpdate(update, h.skipped)) &&
        (!cliVersion || cliVersion === h.cliSkipped) &&
        (!!update || !!cliVersion),
      task: h.task ? { ...h.task, progress: h.taskOutput.lastLines(5) } : null,
      installMethods: h.installPlans.map(({ id, label, command, available }) => ({
        id,
        label,
        command,
        available,
      })),
      cli: cliCommandName
        ? {
            command: cliCommandName,
            installed: detection?.cli ?? own?.installed ?? null,
            method: h.cliMethod,
            update: cliVersion && cliCommand ? { version: cliVersion, command: cliCommand } : null,
            checkable: this.parts.updateChecks.canCheckProgram(h),
            newerVersion: cliVersion,
          }
        : null,
      configDir: config
        ? { runs: config.folder, active: active?.folder ?? null, created: !!slot.added?.created }
        : null,
      kettuServer: {
        runs: this.parts.roster.kettuOn(slot.id),
        active: this.parts.roster.running(slot) ? (slot.runtime?.kettu ?? null) : null,
      },
      skills: takesSkills(slot.id, this.parts.roster.kettuOn(slot.id)),
      capabilities: {
        loadSession: capabilities?.loadSession ?? false,
        listSessions: capabilities?.listSessions ?? false,
        ...(() => {
          if (capabilities?.listAllSessions === true) return { listAllSessions: true }
          if (capabilities?.listAllSessions === false || !capabilities?.listSessions) return {}
          // Fallback for cached sessions written before `listAllSessions` was persisted: infer only
          // for Codex and ACP protocols, never for explicit `false` or non-ACP preferred protocols.
          return activeProtocol === 'codex-app-server' ||
            activeProtocol === 'acp' ||
            activeProtocol === 'acp-folders'
            ? { listAllSessions: true }
            : {}
        })(),
        resumeSession: capabilities?.resumeSession ?? false,
        closeSession: capabilities?.closeSession ?? false,
        deleteSession: capabilities?.deleteSession ?? false,
        forkSession,
        forkAtMessage,
        ...(forkAtMessageFallback ? { forkAtMessageFallback: true } : {}),
        steering: capabilities?.steering ?? false,
        ...(rewind ? { rewind: true } : {}),
        ...(capabilities?.rewindFiles ? { rewindFiles: true } : {}),
        ...(capabilities?.branches || slot.def.protocol === 'pi-rpc' ? { branches: true } : {}),
        ...(capabilities?.additionalDirectories !== undefined
          ? { additionalDirectories: capabilities.additionalDirectories }
          : {}),
        reports: this.parts.limits.hasLimits(slot.id) && !consoleSignIn,
        context: this.parts.limits.hasContext(slot.id),
        liveContext:
          this.parts.launch.driver(slot).reads?.context === true || slot.def.readsContext === true,
        ...(this.parts.launch.driver(slot).reads?.contextEstimates || slot.def.contextEstimates
          ? { contextEstimates: true }
          : {}),
        account:
          slot.def.id === 'opencode' ||
          (slot.def.reportsAccount ?? false) ||
          (capabilities?.authStatus ?? false),
        mcpHttp: capabilities?.mcpHttp ?? null,
        prompt: capabilities?.prompt ?? null,
      },
    }
  }

  statuses(): AgentStatus[] {
    return [...this.core.slots.keys()].map((agentId) => this.status(agentId))
  }

  /**
   * Sends the status of the slot and of the other agents of its harness that changed, since a
   * harness's detection, task and updates show in each of them.
   */
  emit(slot: Slot): void {
    const { h } = slot
    if (h.task?.state === 'failed' && this.parts.tasks.taskSettled(h)) h.task = null
    void this.refreshCliCommand(h)
    for (const agent of this.core.agentsOf(h)) {
      const status = this.status(agent.id)
      agent.authCommands = authCommandsIn(status)
      const json = JSON.stringify(status)
      if (json !== agent.lastStatus) {
        agent.lastStatus = json
        this.deps.status(status)
      }
      const remembered = rememberedJson(agent, this.parts.limits.isOfficialDisabled(agent.id))
      if (remembered !== agent.remembered) {
        agent.remembered = remembered
        this.remember()
      }
    }
    const update = updateJson(h)
    if (update !== h.rememberedUpdate) {
      h.rememberedUpdate = update
      this.rememberUpdates()
    }
    this.sendAuthCommands()
    // What another harness's agents show may have changed with it. Every harness is detected at
    // start, so all of them are read again once for a burst of these, not once for each.
    this.authCommandsCheck ??= setImmediate(() => {
      this.authCommandsCheck = null
      for (const agent of this.core.slots.values()) agent.authCommands = null
      this.sendAuthCommands()
    })
  }

  private sendAuthCommands(): void {
    const commands = [
      ...new Set(
        [...this.core.slots].flatMap(
          ([agentId, agent]) => (agent.authCommands ??= authCommandsIn(this.status(agentId))),
        ),
      ),
    ]
    const commandsJson = JSON.stringify(commands)
    if (commandsJson !== this.lastAuthCommands) {
      this.lastAuthCommands = commandsJson
      this.deps.authCommands(commands)
    }
  }

  /**
   * The command that updates the user's program, worked out once a newer version is known: it
   * looks up tools such as brew on PATH, which `status` does not wait for.
   */
  private async refreshCliCommand(h: Harness): Promise<void> {
    const version = this.parts.versions.cliUpdateVersion(h)
    if (!version) {
      this.cliCommandKeys.delete(h)
      this.cliCommands.delete(h)
      return
    }
    const mine = this.parts.versions.userProgram(h)
    const key = [
      version,
      h.cliMethod,
      h.cliGlobal?.dir,
      h.cliBrewCask,
      h.cliExternallyManaged ? '1' : '0',
      mine?.path,
      h.cliChannel,
      h.detection?.cliCustomLauncher ? '1' : '0',
    ].join('\0')
    if (this.cliCommandKeys.get(h) === key) return
    this.cliCommandKeys.set(h, key)
    const plan = await this.parts.updates.cliUpdatePlan(h).catch(() => null)
    if (this.cliCommandKeys.get(h) !== key) return
    if (plan) this.cliCommands.set(h, plan.command)
    else this.cliCommands.delete(h)
    this.emit(this.core.home(h))
  }

  remember(): void {
    if (!this.deps.remember) return
    const agents: AgentsFile['agents'] = {}
    for (const [agentId, slot] of this.core.slots) {
      const entry = rememberedEntry(slot, this.parts.limits.isOfficialDisabled(agentId))
      if (entry) agents[agentId] = entry
    }
    this.deps.remember({ version: 1, agents })
  }

  private rememberUpdates(): void {
    if (!this.deps.rememberUpdates) return
    const agents: AgentUpdatesFile['agents'] = {}
    for (const [harnessId, h] of this.core.harnesses) {
      const entry = updateEntry(h)
      if (entry) agents[harnessId] = entry
    }
    this.deps.rememberUpdates({ version: 1, agents })
  }
}
