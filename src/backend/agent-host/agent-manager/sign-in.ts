// Signing in and out: whether an agent needs a sign-in, the check of a saved one, the sign-in the
// user runs, and the sign-out.

import os from 'node:os'
import path from 'node:path'
import { signsInWithKeyOnly } from '@shared/agents'
import type { AgentId } from '@shared/thread'
import { shellKindForPath } from '@shared/windows-shell'
import { needsShell } from '../../../common/node/find-command'
import { formatCommand, type ShellKind } from '../../../common/node/quote'
import { DELEGATED_SIGN_IN } from '../acp/sign-in'
import { savedGoogleSignIn } from '../antigravity/antigravity-sign-in'
import { removeAgyLocalSignIn } from '../antigravity/antigravity-token'
import type { AgentDefinition, CommandWords, LaunchSpec } from '../catalog'
import { clearCodebuddyLocalCredentials } from '../codebuddy/credentials'
import { parseCodebuddyUserInfo } from '../codebuddy/user-settings'
import type { AgentConnection, AuthMethodInfo } from '../connection'
import { HostError, invalidParams } from '../errors'
import { t } from '../i18n'
import { antigravityLimitsRead, antigravitySignIn } from '../vendor-usage/antigravity'
import { ZCODE_PERSONAL_PROVIDER_CONFIG_VAR, zcodeProviderConfigFile } from '../zcode/credentials'
import { accountIdentityChanged, accountSnapshot } from './account-changes'
import { agentError } from './agent-error'
import type { AgentManagerDeps, LaunchedAgent } from './deps'
import type { Slot } from './slot'
import type { AgentCore } from './core'
import type { AgentParts } from './parts'
import { isNodeBinary, sameCommandPath, isNodeScriptArg } from './versions'

/** How long signing agy in again with the Google sign-in it holds may take. */
const SIGN_IN_CHECK_MS = 30_000

/** Whether an agent method hands its sign-in page to the client, rather than opening a browser here. */
export function handsOverPage(def: AgentDefinition, methodId: string): boolean {
  return methodId === DELEGATED_SIGN_IN || (def.pageSignIns?.includes(methodId) ?? false)
}

export class AgentSignIn {
  constructor(
    private readonly deps: Pick<
      AgentManagerDeps,
      | 'diagnostics'
      | 'env'
      | 'envKeyIsSet'
      | 'launchEnv'
      | 'launcher'
      | 'platform'
      | 'reportsDir'
      | 'sessionRouterPath'
      | 'settings'
    >,
    private readonly core: AgentCore,
    private readonly parts: Pick<
      AgentParts,
      | 'accounts'
      | 'antigravity'
      | 'externalConfig'
      | 'grok'
      | 'idle'
      | 'launch'
      | 'limits'
      | 'options'
      | 'processes'
      | 'roster'
      | 'status'
    >,
  ) {}

  /**
   * Google Antigravity's sign-in from what agy showed and the key Kettu holds for it: agy writes
   * its auth state file only when an ACP client calls `authenticate`, so a sign-in in its app or
   * terminal leaves none.
   */
  decideSignIn(slot: Slot): string | null {
    const key = slot.def.keySignIn
    const method = antigravitySignIn({
      answered: slot.answeredSignIn,
      file: slot.signInFile,
      key: !!key && this.deps.envKeyIsSet?.(slot.id, key.variable) === true,
    })
    if (method !== slot.signInMethod) {
      slot.signInMethod = method
      this.parts.status.emit(slot)
    }
    return method
  }

  /** 通过 CodeBuddy ACP 扩展方法 `_codebuddy.ai/getUserInfo` 读取当前登录账号信息。 */
  async readCodebuddySignIn(slot: Slot, connection: AgentConnection): Promise<void> {
    const request = connection.request?.bind(connection)
    if (!request) return
    let reply: unknown
    try {
      reply = await request<unknown>('_codebuddy.ai/getUserInfo', {})
    } catch (error) {
      // 旧版本 CodeBuddy 未实现 `_codebuddy.ai/getUserInfo` 时静默忽略。
      if (this.parts.grok.isMethodNotFoundError(error)) return
      throw error
    }
    const account = parseCodebuddyUserInfo(reply)
    if (account) {
      // `_codebuddy.ai/getUserInfo` reads cached local session metadata without validating the
      // cloud token; while 401 credential expiry is active, never flip back to `'signed-in'`.
      if (slot.credentialExpired) return
      this.parts.accounts.setAccount(slot, account)
      if (slot.signIn !== 'signed-in') this.signedIn(slot.id)
    } else if (!slot.apiKey && slot.account?.kind === 'account') {
      if (slot.credentialExpired) {
        slot.account = null
        this.parts.status.emit(slot)
        return
      }
      // Previously signed in via subscription with no API key, and getUserInfo is now empty.
      this.signedOut(slot)
    }
  }

  /** The agent says it is signed out: its account and the plan it read are gone. */
  signedOut(slot: Slot): void {
    const before = accountSnapshot(slot)
    slot.signIn = 'required'
    slot.credentialExpired = false
    slot.account = null
    slot.grokIdentityCache = null
    slot.limits.clear()
    this.parts.antigravity.clearAntigravityLimitsDeferred(slot)
    slot.agyOptionsAllowShrink = false
    slot.agyStaleCatalogProbedSignature = null
    slot.balances = []
    slot.resets = null
    slot.resetsError = null
    this.parts.status.emit(slot)
    if (accountIdentityChanged(before, accountSnapshot(slot))) {
      void this.core.hooks.accountChanged(slot.id)
    }
  }

  authRequired(agentId: AgentId, options?: { credentialExpired?: boolean }): void {
    const slot = this.core.slots.get(agentId)
    if (!slot || slot.signInCheck) return
    const expired =
      options?.credentialExpired === true ||
      slot.signIn === 'signed-in' ||
      (slot.account !== null && slot.account.kind !== 'none')
    if (this.checksSavedSignIn(slot)) {
      slot.signInCheck = this.checkSavedSignIn(slot, expired).finally(() => {
        slot.signInCheck = null
      })
      return
    }
    const nextExpired = slot.credentialExpired || expired
    if (slot.signIn === 'required' && slot.credentialExpired === nextExpired) return
    slot.signIn = 'required'
    slot.credentialExpired = nextExpired
    this.parts.antigravity.clearAntigravityLimitsDeferred(slot)
    this.parts.status.emit(slot)
  }

  /**
   * Whether a refused sign-in is first checked against the Google sign-in agy holds: once per
   * process of the default Antigravity agent, whose sign-in is the user's terminal `agy`'s.
   */
  private checksSavedSignIn(slot: Slot): boolean {
    return (
      slot.def.id === 'antigravity' &&
      !!slot.def.configFlag &&
      !this.core.ownHome(slot) &&
      !!slot.runtime &&
      slot.launched !== null &&
      slot.signInChecked !== slot.launched
    )
  }

  /**
   * agy refused a session though it may still hold a Google sign-in: its ACP mode keeps to the
   * method its last ACP client chose, such as an API key that is gone since. When a scratch agy
   * shows that sign-in, the running one is signed in with it, which opens no browser; otherwise
   * the agent must sign in.
   */
  private async checkSavedSignIn(slot: Slot, expired = false): Promise<void> {
    const { runtime, launched } = slot
    slot.signInChecked = launched
    const log = (level: 'info' | 'warn', message: string): void =>
      this.deps.diagnostics.log(level, `${slot.name}: ${message}`)
    try {
      const method = await savedGoogleSignIn({
        parent: this.deps.reportsDir,
        launch: (folder) => this.launchSignInCheck(slot, folder),
      })
      // A process started since is checked on its own refusal.
      if (!runtime || slot.runtime !== runtime) return
      if (method) {
        const abort = new AbortController()
        const timer = setTimeout(() => abort.abort(), SIGN_IN_CHECK_MS)
        try {
          // A page to open means a new sign-in, which is the user's to start.
          await runtime.connection.authenticate(method, {
            openLink: () => abort.abort(),
            signal: abort.signal,
          })
        } finally {
          clearTimeout(timer)
        }
        log('info', `signed in again with the Google sign-in agy holds (${method})`)
        slot.signIn = 'signed-in'
        slot.credentialExpired = false
        slot.accountRefused = false
        await this.parts.antigravity.syncAntigravityIdentity(slot)
        this.parts.status.emit(slot)
        await this.core.hooks.accountChanged(slot.id)
        this.core.hooks.signedIn(slot.id)
        if (this.parts.limits.hasLimits(slot.id)) {
          this.parts.limits.refreshLimits(slot.id, { force: true }).catch((error: unknown) => {
            log('warn', `the plan limits read failed: ${agentError(error).message}`)
          })
        }
        return
      }
      log('info', 'refused a session and holds no Google sign-in')
    } catch (error) {
      log('warn', `could not sign in again with its Google sign-in: ${agentError(error).message}`)
    }
    const nextExpired = slot.credentialExpired || expired
    if (slot.signIn === 'required' && slot.credentialExpired === nextExpired) return
    slot.signIn = 'required'
    slot.credentialExpired = nextExpired
    this.parts.antigravity.clearAntigravityLimitsDeferred(slot)
    this.parts.status.emit(slot)
  }

  /** The user's `agy acp` as the agent runs it, with its folder in `folder` instead. */
  private launchSignInCheck(slot: Slot, folder: string): LaunchedAgent {
    const words = this.parts.roster.display(slot)
    const program = this.parts.roster.binaryProgram(slot)
    const flag = slot.def.configFlag!
    const paths = this.deps.platform === 'win32' ? path.win32 : path.posix
    const args = [...words.args, flag.flag, paths.join(folder, flag.under)]
    const base = this.deps.env.agentEnv(slot.id)
    const env = this.deps.launchEnv?.(slot.id, base) ?? base
    const spec: LaunchSpec = {
      command: program,
      args,
      env: words.env,
      shell: needsShell(program, this.deps.platform),
      display: { ...words, args },
    }
    return this.deps.launcher.launch(slot.def, spec, env, { stderr: () => {}, event: () => {} })
  }

  /**
   * Marks the agent as signed in after a session request succeeded.
   * When `slot.credentialExpired` is set (after a 401/`auth_required`), unverified local setup
   * calls such as `session/new` or prepared sessions are ignored so they cannot falsely restore
   * `'signed-in'`; only real authentication or a verified prompt completion clears expiry.
   */
  signedIn(agentId: AgentId, options?: { verified?: boolean }): void {
    const slot = this.core.slots.get(agentId)
    if (!slot) return
    if (slot.credentialExpired && options?.verified !== true) return
    const staleNone = slot.account?.kind === 'none'
    if (
      slot.signIn === 'signed-in' &&
      !slot.accountRefused &&
      !staleNone &&
      !slot.credentialExpired
    ) {
      return
    }
    const wasRequired = slot.signIn === 'required'
    slot.signIn = 'signed-in'
    slot.credentialExpired = false
    slot.accountRefused = false
    if (staleNone) slot.account = null
    this.parts.status.emit(slot)
    if (wasRequired && options?.verified === true) this.core.hooks.signedIn(slot.id)
    if (slot.def.id === 'claude-code' && slot.account === null) {
      void this.parts.accounts.syncClaudeConfiguredAccount(slot)
    }
    if (slot.def.id === 'codex' && slot.account === null) {
      void this.parts.accounts.syncCodexConfiguredAccount(slot)
    }
  }

  /**
   * Runs one of the agent's own sign-in methods for the client that asked, where a page the agent
   * hands over opens. A paired device may not start one that opens a browser on this computer
   * instead, which nobody there may see. A new sign-in stops one still in progress.
   */
  async authenticate(
    agentId: AgentId,
    methodId: string,
    client: { device: boolean; openLink(url: string): void },
  ): Promise<void> {
    const runtime = await this.parts.launch.ensureReady(agentId)
    const method = runtime.init.authMethods.find((m) => m.id === methodId)
    if (!method) {
      throw invalidParams(
        t('agent.noSignInMethod', { agent: this.core.name(agentId), method: methodId }),
      )
    }
    if (method.type === 'env') {
      throw invalidParams(
        t('agent.keyInSettings', { method: method.name, agent: this.core.name(agentId) }),
      )
    }
    if (method.type !== 'agent') {
      throw invalidParams(t('agent.signInInTerminal', { method: method.name }))
    }
    const slot = this.core.slot(agentId)
    if (client.device && !handsOverPage(slot.def, methodId)) {
      throw new HostError('forbidden', t('agent.signInOnComputer', { agent: slot.name }))
    }
    slot.signInAbort?.abort()
    const abort = new AbortController()
    slot.signInAbort = abort
    const isAntigravity = slot.def.id === 'antigravity'
    const prevAgyEmail = slot.agyEmail
    const prevClearedKey = slot.agyClearedIdentityKey
    if (isAntigravity) {
      slot.agyStateEpoch++
      if (!this.core.ownHome(slot) && !slot.agyClearedIdentityKey) {
        slot.agyClearedIdentityKey = await this.parts.antigravity.captureAgyIdentityKey(slot)
      }
      slot.agyEmail = null
    }
    try {
      await runtime.connection.authenticate(methodId, {
        openLink: client.openLink,
        signal: abort.signal,
      })
    } catch (error) {
      if (isAntigravity) {
        slot.agyEmail = prevAgyEmail
        slot.agyClearedIdentityKey = prevClearedKey
      }
      if (abort.signal.aborted) {
        throw new HostError('agent_error', t('agent.signInCancelled', { agent: slot.name }))
      }
      throw agentError(error)
    } finally {
      if (slot.signInAbort === abort) {
        slot.signInAbort = null
        this.parts.idle.sessionsChanged(agentId)
      }
    }
    if (isAntigravity) {
      slot.limits.clear()
      slot.limitsReadAt = 0
      this.parts.limits.clearLimitsError(slot)
      this.parts.limits.resetLimitsBackoff(slot)
    } else {
      slot.limitsReadAt = 0
      this.parts.limits.resetLimitsBackoff(slot)
    }
    if (slot.account?.kind === 'none') slot.account = null
    slot.signIn = 'signed-in'
    slot.credentialExpired = false
    slot.accountRefused = false
    await this.parts.antigravity.syncAntigravityIdentity(slot)
    if (runtime.init.capabilities.authStatus && runtime.connection.readAuthStatus) {
      await runtime.connection.readAuthStatus().catch((error: unknown) => {
        this.deps.diagnostics.log(
          'warn',
          `${slot.name}: auth/status failed: ${(error as Error).message}`,
        )
      })
    }
    if (slot.def.id === 'grok') {
      slot.grokIdentityCache = null
      await this.parts.grok
        .readGrokSignIn(slot, runtime.connection, runtime.init, false)
        .catch((error: unknown) => {
          this.deps.diagnostics.log(
            'warn',
            `${slot.name}: its sign-in read failed: ${(error as Error).message}`,
          )
        })
    }
    if (slot.def.id === 'codebuddy' && !signsInWithKeyOnly(agentId)) {
      await this.readCodebuddySignIn(slot, runtime.connection).catch((error: unknown) => {
        this.deps.diagnostics.log(
          'warn',
          `${slot.name}: its user info read failed: ${(error as Error).message}`,
        )
      })
    }
    this.parts.status.emit(slot)
    await this.core.hooks.accountChanged(agentId)
    this.core.hooks.signedIn(agentId)
    // 浏览器或委托 OAuth 完成后在后台补刷一次套餐限额，避免 Settings 停留空配额或旧缓存。
    const shouldRefreshLimits =
      this.parts.limits.hasLimits(agentId) &&
      (!isAntigravity ||
        (this.core.ownHome(slot)
          ? slot.agyTokenPresent
          : antigravityLimitsRead(slot.signInMethod ?? methodId) === 'read')) &&
      !(slot.def.id === 'cline' && slot.account?.kind === 'api_key')
    if (shouldRefreshLimits) {
      this.parts.limits.refreshLimits(agentId, { force: true }).catch((error: unknown) => {
        this.deps.diagnostics.log(
          'warn',
          `${slot.name}: the plan limits read failed: ${agentError(error).message}`,
        )
      })
    }
    if (
      (slot.def.id === 'codebuddy' || slot.def.id === 'devin') &&
      !slot.optionsRun &&
      runtime.connection.unpromptedSessions
    ) {
      if (slot.def.id === 'devin') {
        slot.genericOptionsProbedAt = 0
        slot.genericOptionsProbedFingerprint = null
      }
      this.parts.options.scheduleOptionsRefresh(slot)
    }
  }

  /** Stops the agent's sign-in in progress, whose `authenticate` then rejects. */
  cancelSignIn(agentId: AgentId): void {
    this.core.slots.get(agentId)?.signInAbort?.abort()
  }

  async logout(agentId: AgentId): Promise<void> {
    const slot = this.core.registeredSlot(agentId)
    const ownHome = slot.def.id === 'antigravity' ? this.core.ownHome(slot) : null
    if (ownHome) {
      this.parts.antigravity.cancelAntigravityLogin(agentId)
      if (slot.runtime?.init.capabilities.logout) {
        await slot.runtime.connection.logout().catch(() => {})
      }
      await removeAgyLocalSignIn(ownHome, this.deps.platform)
      if (slot.runtime && this.core.hooks.liveSessions(agentId) === 0) {
        await this.parts.processes.stopProcess(slot)
      }
      slot.signIn = 'required'
      slot.credentialExpired = false
      slot.account = null
      slot.agyStateEpoch++
      slot.agyTokenPresent = false
      slot.agyEmail = null
      slot.agyPlanNeedsRefresh = false
      slot.agyOptionsAllowShrink = false
      slot.agyStaleCatalogProbedSignature = null
      slot.signInFile = null
      slot.answeredSignIn = null
      slot.signInAnswered = false
      slot.limits.clear()
      slot.limitsReadAt = 0
      this.parts.antigravity.clearAntigravityLimitsDeferred(slot)
      this.parts.status.emit(slot)
      await this.core.hooks.accountChanged(agentId)
      return
    }
    const runtime = await this.parts.launch.ensureReady(agentId)
    if (!runtime.init.capabilities.logout) {
      throw new HostError(
        'agent_unavailable',
        t('agent.noLogout', { agent: this.core.name(agentId) }),
      )
    }
    try {
      await runtime.connection.logout()
    } catch (error) {
      throw agentError(error)
    }
    slot.signIn = 'required'
    slot.credentialExpired = false
    slot.account = null
    slot.grokIdentityCache = null
    slot.limits.clear()
    slot.limitsReadAt = 0
    this.parts.antigravity.clearAntigravityLimitsDeferred(slot)
    slot.answeredSignIn = null
    slot.signInAnswered = false
    if (slot.def.id === 'antigravity') {
      slot.agyStateEpoch++
      slot.agyUsesFileStorage = false
      slot.agyEmail = null
      slot.agyPlanNeedsRefresh = false
      slot.agyOptionsAllowShrink = false
      slot.agyStaleCatalogProbedSignature = null
      slot.agyClearedIdentityKey = await this.parts.antigravity.captureAgyIdentityKey(slot)
    }
    this.parts.status.emit(slot)
    await this.core.hooks.accountChanged(agentId)
  }

  /** Whether Kettu supports explicit local credential cleanup for this slot right now. */
  canClearCredentials(slot: Slot): boolean {
    return slot.credentialExpired && slot.def.id === 'codebuddy' && !signsInWithKeyOnly(slot.id)
  }

  /**
   * Explicitly removes expired local credential files for an agent (currently default Codebuddy
   * Code) after a 401 failure so the user can sign in cleanly without stale cached credentials.
   */
  async clearCredentials(agentId: AgentId): Promise<void> {
    const slot = this.core.registeredSlot(agentId)
    if (slot.def.id !== 'codebuddy' || signsInWithKeyOnly(agentId)) {
      throw invalidParams(t('agent.noClearCredentials', { agent: slot.name }))
    }
    if (!slot.credentialExpired) {
      throw invalidParams(t('agent.credentialsNotExpired', { agent: slot.name }))
    }
    slot.signInAbort?.abort()
    await this.core.hooks.accountChanged(agentId)
    if (slot.runtime && this.core.hooks.liveSessions(agentId) === 0) {
      await this.parts.processes.stopProcess(slot)
    }
    const env = this.deps.env.agentEnv(agentId)
    const home = this.parts.externalConfig.openCodeHome(env)
    const { removed } = await clearCodebuddyLocalCredentials({
      env,
      home,
      platform: this.deps.platform,
    })
    this.deps.diagnostics.event(
      agentId,
      'credentials cleared',
      removed.length > 0 ? `${removed.length} file(s)` : 'already absent',
    )
    slot.signIn = 'required'
    slot.credentialExpired = false
    slot.account = null
    slot.accountRefused = false
    slot.limits.clear()
    slot.limitsReadAt = 0
    this.parts.antigravity.clearAntigravityLimitsDeferred(slot)
    slot.answeredSignIn = null
    slot.signInAnswered = false
    this.parts.status.emit(slot)
  }

  /** What a terminal sign-in runs: the command the agent names, or its launch command. */
  /** Shell syntax expected by the built-in terminal on this host (posix for Git Bash on Windows). */
  terminalShellKind(): ShellKind {
    const { platform } = this.deps
    const configured =
      this.deps.settings().terminalShellPath ??
      (platform === 'win32' ? this.deps.env.get('SHELL') : null)
    return shellKindForPath(configured, platform)
  }

  /**
   * Launch args with trailing ACP launch flags (and any per-session router prefix) removed,
   * leaving only the runner/entry script arguments for invoking subcommands such as `login`.
   */
  private launchBaseArgs(slot: Slot, display: CommandWords): string[] {
    const { launch } = slot.def
    const launched =
      launch.kind === 'package'
        ? (launch.args ?? [])
        : launch.kind === 'binary' || launch.kind === 'uvx'
          ? launch.args
          : []
    let args = [...display.args]
    if (
      launched.length > 0 &&
      args.length >= launched.length &&
      launched.every((word, index) => args[args.length - launched.length + index] === word)
    ) {
      args = args.slice(0, args.length - launched.length)
    }
    if (
      launch.kind === 'package' &&
      launch.perSession &&
      this.deps.sessionRouterPath &&
      args[0] === this.deps.sessionRouterPath
    ) {
      // Router prefix is `[sessionRouterPath, ...sessionFlagArgs, node]` followed by the entry.
      args = args.length > 1 ? [args[args.length - 1]!] : []
    }
    return args
  }

  signInCommand(
    slot: Slot,
    display: CommandWords,
    method: AuthMethodInfo,
    folderEnv: Record<string, string>,
    folderArgs: readonly string[],
  ): string {
    const env = { ...display.env, ...method.env, ...folderEnv }
    // ZCode Desktop 自带 CLI 在默认 display.env 中写入了默认个人配置路径，多账号隔离终端登录时需指向隔离目录。
    if (
      slot.def.id === 'zcode' &&
      folderEnv.ZCODE_DATA_BASE_DIR &&
      display.env?.[ZCODE_PERSONAL_PROVIDER_CONFIG_VAR] &&
      !method.env?.[ZCODE_PERSONAL_PROVIDER_CONFIG_VAR]
    ) {
      env[ZCODE_PERSONAL_PROVIDER_CONFIG_VAR] = zcodeProviderConfigFile(
        folderEnv,
        os.homedir(),
        this.deps.platform,
      )
    }
    const terminalShell = this.terminalShellKind()
    if (slot.def.id === 'kimi' && method.id === 'login') {
      return formatCommand(
        { command: display.command, args: [display.args[0], '--login'], env },
        this.deps.platform,
        terminalShell,
      )
    }
    if (method.command) {
      const { platform } = this.deps
      const baseArgs = this.launchBaseArgs(slot, display)
      const reportsBareNode =
        isNodeBinary(method.command, platform) ||
        (slot.def.launch.kind === 'package' &&
          baseArgs.length > 0 &&
          sameCommandPath(method.command, display.command, platform))
      if (reportsBareNode) {
        const firstArg = method.args[0]
        const entry = baseArgs.at(-1)
        const alreadyHasScript = Boolean(
          firstArg &&
          ((entry && sameCommandPath(firstArg, entry, platform)) ||
            isNodeScriptArg(firstArg, platform)),
        )
        // Package harnesses launched via Node may report `process.execPath` (node) in
        // `_meta["terminal-auth"]`, dropping their entry script; fall back to launch command + script.
        if (
          !alreadyHasScript &&
          !(isNodeBinary(display.command, platform) && baseArgs.length === 0)
        ) {
          return formatCommand(
            { command: display.command, args: [...baseArgs, ...method.args], env },
            platform,
            terminalShell,
          )
        }
      }
      return formatCommand(
        { command: method.command, args: method.args, env },
        platform,
        terminalShell,
      )
    }
    return formatCommand(
      { command: display.command, args: [...display.args, ...method.args, ...folderArgs], env },
      this.deps.platform,
      terminalShell,
    )
  }
}
