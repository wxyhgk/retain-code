// The secrets main's key store holds, as main pushes them: the Marketplace keys, agents'
// environment keys, the Bot channels' and webhooks' credentials, and the provider keys.

import { PRODUCT_NAME } from '@shared/product'
import type { AgentId } from '@shared/thread'
import { HostError } from '../errors'
import { parseSignIns } from '../marketplace/oauth'
import { parseMarketKeys } from '../marketplace/servers'
import type { HostCore } from './core'
import type { HostOptions } from './options'
import type { HostParts } from './parts'
import type { SessionStart } from '../turn-origin'

export class HostSecrets {
  private agentEnvKeys: Record<string, Record<string, string>> = {}
  /** The secrets of the Bots' webhook entries, by entry id, as main's key store holds them. */
  private botWebhookSecrets: Record<string, string> = {}
  private readonly botWebhookSecretCalls = new Map<number, (error: string | null) => void>()
  private nextBotWebhookSecretCall = 1
  /** Each Bot channel connection's credentials, by connection id, as main's key store holds them. */
  private botChannelSecrets: Record<string, Record<string, string>> = {}
  private botChannelSecretsLoaded = false
  private readonly botChannelSecretCalls = new Map<number, (error: string | null) => void>()
  private nextBotChannelSecretCall = 1
  private readonly providerKeyCalls = new Map<number, (error: string | null) => void>()
  private nextProviderKeyCall = 1

  constructor(
    private readonly options: HostOptions,
    private readonly core: HostCore,
    private readonly parts: Pick<
      HostParts,
      'bots' | 'mcpLibrary' | 'mcpRouter' | 'plugins' | 'providers' | 'workflows'
    >,
  ) {}

  /**
   * `host:market-keys`: every value of the Marketplace servers' inputs, replacing those before.
   * They stay in memory and go only into what agents are handed; a malformed message is dropped.
   */
  setMarketKeys(
    values: unknown,
    oauth?: unknown,
    agentEnv?: unknown,
    pluginSecrets?: unknown,
    sealKey?: unknown,
    webhookSecrets?: unknown,
    channelSecrets?: unknown,
    providerKeys?: unknown,
    providerKeysPlainText?: unknown,
    providerKeyAddresses?: unknown,
  ): void {
    if (sealKey !== undefined) this.parts.mcpLibrary.backupKeyPushed(sealKey)
    if (providerKeys !== undefined) {
      const clean =
        typeof providerKeys === 'object' && providerKeys !== null && !Array.isArray(providerKeys)
          ? Object.fromEntries(
              Object.entries(providerKeys).filter(
                (entry): entry is [string, string] => typeof entry[1] === 'string',
              ),
            )
          : {}
      const addresses =
        typeof providerKeyAddresses === 'object' && providerKeyAddresses !== null
          ? Object.fromEntries(
              Object.entries(providerKeyAddresses).filter(
                (entry): entry is [string, string[]] =>
                  Array.isArray(entry[1]) && entry[1].every((each) => typeof each === 'string'),
              ),
            )
          : {}
      this.parts.providers.providerLibrary.setSecretKeys(
        clean,
        providerKeysPlainText === true,
        addresses,
      )
    } else {
      this.parts.providers.providerLibrary.setSecretKeys({}, false)
    }
    void this.parts.providers.agentProviders.refreshOpenCodeCache(true).catch(() => {})
    void this.parts.providers.agentProviders.refreshAddedCodexConfigs().catch(() => {})
    // Left out when there are none.
    this.botWebhookSecrets =
      typeof webhookSecrets === 'object' &&
      webhookSecrets !== null &&
      !Array.isArray(webhookSecrets)
        ? Object.fromEntries(
            Object.entries(webhookSecrets).filter(
              (entry): entry is [string, string] => typeof entry[1] === 'string',
            ),
          )
        : {}
    this.channelSecretsPushed(channelSecrets)
    const keys = parseMarketKeys(values)
    const signIns = oauth === undefined ? undefined : parseSignIns(oauth)
    if (!keys || signIns === null) {
      this.core.diagnostics.log('warn', 'host:market-keys was not a map of values; ignored')
      return
    }
    this.parts.mcpRouter.marketInputs = keys
    const previousAgentEnv = this.agentEnvKeys
    if (typeof agentEnv === 'object' && agentEnv !== null && !Array.isArray(agentEnv)) {
      this.agentEnvKeys = Object.fromEntries(
        Object.entries(agentEnv).flatMap(([id, vars]) =>
          typeof vars === 'object' && vars !== null && !Array.isArray(vars)
            ? [
                [
                  id,
                  Object.fromEntries(
                    Object.entries(vars).filter(
                      (entry): entry is [string, string] => typeof entry[1] === 'string',
                    ),
                  ),
                ],
              ]
            : [],
        ),
      )
    }
    for (const agentId of new Set([
      ...Object.keys(previousAgentEnv),
      ...Object.keys(this.agentEnvKeys),
    ])) {
      if (
        JSON.stringify(previousAgentEnv[agentId] ?? {}) !==
        JSON.stringify(this.agentEnvKeys[agentId] ?? {})
      ) {
        void this.core.agents.agentEnvChanged(agentId as AgentId).catch((error: unknown) => {
          this.core.diagnostics.log(
            'warn',
            `Could not restart ${agentId} after its key changed: ${(error as Error).message}`,
          )
        })
      }
    }
    this.parts.mcpRouter.marketKeysChanged()
    if (signIns) this.parts.mcpRouter.signInsPushed(signIns)
    this.core.hub.broadcast({ type: 'market.keysChanged' })
    this.parts.plugins.secretsPushed(pluginSecrets)
  }

  /** Main's copy of the Bot channel credentials; left out when there are none. */
  private channelSecretsPushed(raw: unknown): void {
    const held: Record<string, Record<string, string>> = {}
    if (typeof raw === 'object' && raw !== null && !Array.isArray(raw)) {
      for (const [id, values] of Object.entries(raw)) {
        if (typeof values !== 'object' || values === null || Array.isArray(values)) continue
        held[id] = Object.fromEntries(
          Object.entries(values).filter(
            (entry): entry is [string, string] => typeof entry[1] === 'string',
          ),
        )
      }
    }
    const firstLoad = !this.botChannelSecretsLoaded
    const changed = JSON.stringify(held) !== JSON.stringify(this.botChannelSecrets)
    this.botChannelSecrets = held
    this.botChannelSecretsLoaded = true
    if (firstLoad || changed) void this.parts.bots.bots.syncChannels()
  }

  /** Keeps a Bot channel connection's credentials in main's or the daemon's key store, or clears them. */
  async askBotChannelSecret(
    connectionId: string,
    values: Readonly<Record<string, string>> | null,
  ): Promise<void> {
    const callId = this.nextBotChannelSecretCall++
    const error = await new Promise<string | null>((resolve) => {
      this.botChannelSecretCalls.set(callId, resolve)
      this.options.send({
        type: 'host:bot-channel-secret',
        callId,
        connectionId,
        values: values ? { ...values } : null,
      })
    })
    if (error !== null) throw new HostError('unavailable', error)
    // The store pushes its whole contents after a change; until then the host uses what it asked for.
    const next = { ...this.botChannelSecrets }
    if (values) next[connectionId] = { ...values }
    else delete next[connectionId]
    this.botChannelSecrets = next
  }

  /** What the Bots and the workflow tasks know of where a session was started. */
  sessionStart(sessionId: string): SessionStart {
    const start = this.parts.bots.bots.sessionStart(sessionId)
    const step = this.core.sessions.sessionTask(sessionId)
    if (!step) return start
    const task = this.parts.workflows.tasks.startOf(step.taskId)
    // A step whose task is gone no longer tells which session started it.
    if (!task) return { ...start, channel: true }
    return { channel: start.channel || task.channel, from: [...start.from, ...task.from] }
  }

  /** `bot-channel-secret-result`: main's or the daemon's answer to a credentials change. */
  botChannelSecretResult(callId: number, error: string | null): void {
    const resolve = this.botChannelSecretCalls.get(callId)
    if (!resolve) return
    this.botChannelSecretCalls.delete(callId)
    resolve(error)
  }

  /** 将模型服务商 API Key 持久化到主进程或 daemon 的加密密钥库，传 null 时清除。 */
  async askProviderKey(
    providerId: string,
    value: string | null,
    addresses?: readonly string[],
  ): Promise<void> {
    const callId = this.nextProviderKeyCall++
    const error = await new Promise<string | null>((resolve) => {
      this.providerKeyCalls.set(callId, resolve)
      this.options.send({
        type: 'host:provider-key',
        callId,
        providerId,
        value,
        ...(addresses ? { addresses: [...addresses] } : {}),
      })
    })
    if (error !== null) throw new HostError('unavailable', error)
  }

  /** `provider-key-result`：接收主进程或 daemon 对服务商密钥写入/清除的应答。 */
  providerKeyResult(callId: number, error: string | null): void {
    const resolve = this.providerKeyCalls.get(callId)
    if (!resolve) return
    this.providerKeyCalls.delete(callId)
    resolve(error)
  }

  /** Keeps a webhook entry's secret in main's or the daemon's key store, or clears it. */
  async askBotWebhookSecret(entryId: string, value: string | null): Promise<void> {
    const callId = this.nextBotWebhookSecretCall++
    const error = await new Promise<string | null>((resolve) => {
      this.botWebhookSecretCalls.set(callId, resolve)
      this.options.send({ type: 'host:bot-webhook-secret', callId, entryId, value })
    })
    if (error !== null) throw new HostError('unavailable', error)
  }

  /** `bot-webhook-secret-result`: main's or the daemon's answer to a secret's change. */
  botWebhookSecretResult(callId: number, error: string | null): void {
    const resolve = this.botWebhookSecretCalls.get(callId)
    if (!resolve) return
    this.botWebhookSecretCalls.delete(callId)
    resolve(error)
  }

  /** Main is gone: every call awaiting it fails, as its own limit would. */
  failCalls(): void {
    for (const resolve of this.botChannelSecretCalls.values())
      resolve(`${PRODUCT_NAME} stopped before it answered.`)
    this.botChannelSecretCalls.clear()
    for (const resolve of this.botWebhookSecretCalls.values())
      resolve(`${PRODUCT_NAME} stopped before it answered.`)
    this.botWebhookSecretCalls.clear()
    for (const resolve of this.providerKeyCalls.values())
      resolve(`${PRODUCT_NAME} stopped before it answered.`)
    this.providerKeyCalls.clear()
  }

  /** Whether main has sent the Bot channel credentials yet. */
  channelSecretsLoaded(): boolean {
    return this.botChannelSecretsLoaded
  }

  /** A Bot channel connection's credentials, or null when main holds none. */
  channelSecret(connectionId: string): Record<string, string> | null {
    return Object.hasOwn(this.botChannelSecrets, connectionId)
      ? this.botChannelSecrets[connectionId]!
      : null
  }

  /** A Bot webhook's secret, or null when main holds none. */
  webhookSecret(entryId: string): string | null {
    return Object.hasOwn(this.botWebhookSecrets, entryId) ? this.botWebhookSecrets[entryId]! : null
  }

  /** The environment keys main holds for an agent. */
  agentEnvOf(agentId: string): Record<string, string> {
    return this.agentEnvKeys[agentId] ?? {}
  }

  /** Whether main holds a value for one of an agent's environment keys. */
  hasAgentEnvKey(agentId: string, variable: string): boolean {
    return typeof this.agentEnvKeys[agentId]?.[variable] === 'string'
  }
}
