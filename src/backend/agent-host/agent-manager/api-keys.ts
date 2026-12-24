// API keys and the agents' environment: the keys the user sets, and what a change of them or of a
// credentials file means for a running agent.

import os from 'node:os'
import path from 'node:path'
import type { AgentId } from '@shared/thread'
import { type Env, getEnv } from '../../../common/node/find-command'
import {
  type ApiKeyInput,
  checkApiKey,
  clearCodebuddyKey,
  readCodebuddyKey,
  writeCodebuddyKey,
} from '../agent-config/api-key'
import { EXTENSIONS_FOLDER } from '../catalog'
import type { AgentConnection, AgentInit } from '../connection'
import {
  clearApiKey as clearDshKey,
  readApiKey as readDshKey,
  writeApiKey as writeDshKey,
} from '../dsh/credentials'
import { invalidParams } from '../errors'
import {
  clearGlmKey,
  GLM_API_KEY_VAR,
  glmCredentialsFile,
  readGlmFileKey,
  readGlmSignInState,
  writeGlmKey,
} from '../glm/credentials'
import { t } from '../i18n'
import {
  ensureZCodeIsolatedSecret,
  inspectZCodeSignIn,
  zcodeAccountCacheFile,
  zcodeCredentialsFile,
} from '../zcode/credentials'
import type { AgentManagerDeps } from './deps'
import type { Slot } from './slot'
import type { AgentCore } from './core'
import type { AgentParts } from './parts'

export class ApiKeys {
  constructor(
    private readonly deps: Pick<
      AgentManagerDeps,
      'adaptersDir' | 'diagnostics' | 'env' | 'envKeyIsSet' | 'platform'
    >,
    private readonly core: AgentCore,
    private readonly parts: Pick<
      AgentParts,
      'accounts' | 'detection' | 'harnessSettings' | 'processes' | 'status' | 'usageLimits'
    >,
  ) {}

  /** 旧版按智能体独立填写的 API Key 迁移至统一模型服务商库后，清除历史标记位。 */
  clearLegacyApiKeyFlag(agentId: AgentId): void {
    const slot = this.core.slots.get(agentId)
    if (!slot || !slot.apiKey) return
    slot.apiKey = false
    this.parts.status.remember()
    this.parts.status.emit(slot)
  }

  /**
   * 为厂商专属智能体（DeepSeek Harness、Codebuddy Code、GLM Agent）写入独立 API Key。
   * Claude Code 与 Codex 统一使用模型服务商库管理。
   */
  async setApiKey(agentId: AgentId, input: ApiKeyInput): Promise<void> {
    const slot = this.core.registeredSlot(agentId)
    await this.parts.detection.detectAll()
    const wasRequired = slot.signIn === 'required'
    const checked = checkApiKey(input)
    if (slot.def.id === 'deepseek') {
      await writeDshKey(this.parts.harnessSettings.dshFolder(slot), checked.key)
    } else if (slot.def.id === 'codebuddy') {
      await writeCodebuddyKey(this.parts.harnessSettings.settingsFile(slot), checked)
    } else if (slot.def.id === 'glm') {
      await writeGlmKey(this.glmCredentialsPath(slot), checked.key)
    } else {
      throw invalidParams(t('agent.noApiKey', { agent: slot.def.name }))
    }
    this.deps.diagnostics.event(agentId, 'api key', 'set')
    slot.apiKey = true
    await this.credentialsChanged(slot)
    if (slot.def.id === 'glm') await this.readGlmSignIn(slot, { wasRequired })
  }

  /** 清理通过 `setApiKey` 为厂商专属智能体写入的 API Key。 */
  async clearApiKey(agentId: AgentId): Promise<void> {
    const slot = this.core.registeredSlot(agentId)
    await this.parts.detection.detectAll()
    if (slot.def.id === 'deepseek') await clearDshKey(this.parts.harnessSettings.dshFolder(slot))
    else if (slot.def.id === 'codebuddy')
      await clearCodebuddyKey(this.parts.harnessSettings.settingsFile(slot))
    else if (slot.def.id === 'glm') await clearGlmKey(this.glmCredentialsPath(slot))
    else throw invalidParams(t('agent.noApiKey', { agent: slot.def.name }))
    this.deps.diagnostics.event(agentId, 'api key', 'cleared')
    slot.apiKey = false
    await this.credentialsChanged(slot)
    if (slot.def.id === 'glm') await this.readGlmSignIn(slot)
  }

  /**
   * The key `setApiKey` keeps for a vendor agent, as its own file holds it now; null when it holds
   * none. A key the agent's environment gives is not Kettu's and is not read.
   */
  async readApiKey(agentId: AgentId): Promise<string | null> {
    const slot = this.core.registeredSlot(agentId)
    await this.parts.detection.detectAll()
    if (slot.def.id === 'deepseek') {
      return readDshKey({ DSH_HOME: this.parts.harnessSettings.dshFolder(slot) })
    }
    if (slot.def.id === 'codebuddy') {
      return readCodebuddyKey(this.parts.harnessSettings.settingsFile(slot))
    }
    if (slot.def.id === 'glm') return readGlmFileKey(this.glmCredentialsPath(slot))
    throw invalidParams(t('agent.noApiKey', { agent: slot.def.name }))
  }

  async agentEnvChanged(agentId: AgentId): Promise<void> {
    const slot = this.core.registeredSlot(agentId)
    const wasRequired = slot.signIn === 'required'
    const key = slot.def.keySignIn
    slot.keySignInPending =
      key !== undefined && this.deps.envKeyIsSet?.(agentId, key.variable) === true
    // The next start signs in with the key, so a Google plan shown before no longer holds.
    if (slot.keySignInPending) slot.answeredSignIn = null
    if (slot.def.id === 'antigravity') this.parts.usageLimits.decideSignIn(slot)
    await this.credentialsChanged(slot)
    if (slot.def.id === 'opencode' && slot.runtime) {
      const activeCount = (this.core.hooks.activeSessions ?? this.core.hooks.liveSessions)(slot.id)
      if (activeCount === 0) {
        if (this.core.hooks.liveSessions(slot.id) > 0 && this.core.hooks.dropPrepared) {
          await this.core.hooks.dropPrepared(slot.id)
        }
        if (this.core.hooks.liveSessions(slot.id) === 0) {
          await this.parts.processes.stopProcess(slot)
        } else {
          slot.openCodeRestartPending = true
        }
      } else {
        slot.openCodeRestartPending = true
      }
    }
    if (slot.def.id === 'glm') await this.readGlmSignIn(slot, { wasRequired })
    if (slot.def.id === 'claude-code') await this.parts.accounts.syncClaudeConfiguredAccount(slot)
    if (slot.def.id === 'codex') await this.parts.accounts.syncCodexConfiguredAccount(slot)
  }

  /**
   * 内置或托管 Skills 变更后刷新 OpenCode 进程环境变量：空闲时立即回收以重新加载
   * `OPENCODE_CONFIG_CONTENT` 中的最新技能目录，有活跃会话时延后至空闲回收。
   */
  async openCodeSkillsChanged(): Promise<void> {
    for (const slot of this.core.slots.values()) {
      if (slot.def.id !== 'opencode' || !slot.runtime) continue
      const activeCount = (this.core.hooks.activeSessions ?? this.core.hooks.liveSessions)(slot.id)
      if (activeCount === 0) {
        if (this.core.hooks.liveSessions(slot.id) > 0 && this.core.hooks.dropPrepared) {
          await this.core.hooks.dropPrepared(slot.id)
        }
        if (this.core.hooks.liveSessions(slot.id) === 0) {
          await this.parts.processes.stopProcess(slot)
        } else {
          slot.openCodeRestartPending = true
        }
      } else {
        slot.openCodeRestartPending = true
      }
    }
  }

  private glmCredentialsPath(slot: Slot): string {
    return glmCredentialsFile(this.deps.env.agentEnv(slot.id), os.homedir(), this.deps.platform)
  }

  /**
   * Reads GLM Agent's sign-in state from `Z_AI_API_KEY` or `credentials.json` without launching
   * the process. Stops an idle running process when credentials change so the next turn uses them.
   */
  async readGlmSignIn(
    slot: Slot,
    options?: { afterSignIn?: boolean; wasRequired?: boolean },
  ): Promise<void> {
    const env = this.deps.env.agentEnv(slot.id)
    const hasEnvKey = this.deps.envKeyIsSet?.(slot.id, GLM_API_KEY_VAR) === true
    const state = await readGlmSignInState({
      env,
      home: os.homedir(),
      platform: this.deps.platform,
      hasEnvKey,
    })
    const prevFileKey = slot.apiKey
    const prevSignIn = slot.signIn
    slot.apiKey = state.fileKey
    if (
      (options?.afterSignIn || prevFileKey !== state.fileKey) &&
      slot.runtime &&
      this.core.hooks.liveSessions(slot.id) === 0
    ) {
      await this.parts.processes.stopProcess(slot)
    }
    if (state.signedIn) {
      this.parts.accounts.setAccount(slot, {
        kind: 'api_key',
        label: t('glm.account.apiKey'),
        email: null,
      })
      if (options?.wasRequired && prevSignIn !== 'required') {
        this.core.hooks.signedIn(slot.id)
      }
    } else {
      this.parts.usageLimits.signedOut(slot, { localOnly: true })
    }
  }

  /**
   * 零解密探测 ZCode 的 OAuth/个人配置登录态，并在多账号隔离目录首次登录前排他初始化受管密钥文件。
   */
  async readZCodeSignIn(slot: Slot): Promise<void> {
    const { env, home, platform } = this.parts.usageLimits.zcodeConfigContext(slot)
    await ensureZCodeIsolatedSecret({
      env,
      home,
      platform,
    }).catch((error: unknown) => {
      this.deps.diagnostics.log(
        'warn',
        `${slot.name}: isolated credential secret setup failed: ${(error as Error).message}`,
      )
    })
    const credsFile = zcodeCredentialsFile(env, home, platform)
    const kettuDir = path.join(this.deps.adaptersDir, EXTENSIONS_FOLDER, slot.def.id)
    const cacheFile = zcodeAccountCacheFile(kettuDir, credsFile, platform)
    const state = await inspectZCodeSignIn({
      env,
      home,
      platform,
      cacheFile,
    })
    if (state.signedIn && state.account) {
      this.parts.accounts.setAccount(slot, state.account)
    } else {
      this.parts.usageLimits.signedOut(slot, { localOnly: true })
    }
  }

  /**
   * Signs in with the key Kettu keeps once it changed: the agent reads it from its environment
   * only when asked to sign in with it. A failure is logged and leaves the sign-in to the user.
   */
  async signInWithKey(
    slot: Slot,
    connection: AgentConnection,
    init: AgentInit,
    env: Env,
  ): Promise<void> {
    const key = slot.def.keySignIn
    if (!key || !slot.keySignInPending) return
    if (!getEnv(env, key.variable, this.deps.platform)) return
    if (!init.authMethods.some((method) => method.id === key.method)) return
    slot.keySignInPending = false
    try {
      await connection.authenticate(key.method, {
        openLink: () => {},
        signal: AbortSignal.timeout(this.core.timings.initializeMs),
      })
      slot.signIn = 'signed-in'
      slot.credentialExpired = false
    } catch (error) {
      this.deps.diagnostics.log(
        'warn',
        `${slot.name}: signing in with its key failed: ${(error as Error).message}`,
      )
    }
  }

  /** The account and limits belong to the old credentials; idle sessions and process go with them. */
  async credentialsChanged(slot: Slot): Promise<void> {
    slot.account = null
    slot.claudeTokenIdentityAuthoritative = false
    slot.claudeAuthStatusOAuthToken = false
    slot.providersReadAt = 0
    slot.providersNextReadAt = 0
    slot.limits.clear()
    slot.limitsReadAt = 0
    this.parts.usageLimits.resetLimitsBackoff(slot)
    this.parts.usageLimits.clearLimitsError(slot)
    slot.resets = null
    slot.resetsError = null
    slot.resetsReadAt = 0
    slot.signIn = 'unknown'
    slot.credentialExpired = false
    await this.core.hooks.accountChanged(slot.id)
    if (slot.runtime && this.core.hooks.liveSessions(slot.id) === 0)
      await this.parts.processes.stopProcess(slot)
    this.parts.status.emit(slot)
  }
}
