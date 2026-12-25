// The Kettu account this computer is signed in to: the hellos that name it, adding this computer
// to the account's other hosts by its pairing key, and attaching a signed-out daemon to it.

import type { DaemonDelegationMode } from '@shared/account-api'
import type { DelegateDaemonAnswer } from '@shared/host-control'
import { PRODUCT_NAME } from '@shared/product'
import { deviceId, isDeviceModel, normalizeDeviceName } from '@shared/remote/device'
import type { AccountAttachResult } from '@shared/remote/host-admin'
import type { KnownHost } from '@shared/remote/hosts'
import {
  ACCOUNT_ATTACH_FEATURE,
  BROWSER_FEATURE,
  type Hello,
  IMAGE_REFS_FEATURE,
  isAccountId,
  isClientId,
  MIN_PROTOCOL_VERSION,
  PROTOCOL_VERSION,
  RESPONSE_STREAM_FEATURE,
  STRUCTURED_DIFF_FEATURE,
  TOOL_DIGESTS_FEATURE,
  TOOL_OUTPUT_APPEND_FEATURE,
  type Welcome,
  PLUGIN_PAGES_FEATURE,
  PLUGIN_FRAMES_FEATURE,
  PLUGIN_AGENTS_FEATURE,
} from '@shared/remote/protocol'
import { REGIONS_CHANNEL_FEATURE } from '@shared/remote/relay-regions'
import type { ClientCore } from './core'
import type { HostClientOptions } from './options'
import type { ClientParts } from './parts'
import type { HostSession } from './session'

/** 为未登录的 daemon 挂载账号凭证时的加密 RPC 超时时间。 */
const ACCOUNT_ATTACH_TIMEOUT_MS = 20_000

/** 单次为未登录 daemon 代签发并挂载账号凭证的最终结果。 */
export type DaemonAttachOutcome =
  | { kind: 'attached'; account: string; clientId: string }
  | { kind: 'already_signed_in'; account: string; clientId?: string }
  | { kind: 'other_account'; accountId: string | null }
  | { kind: 'device_limit'; detail?: string }
  | { kind: 'signed_out' }
  | { kind: 'unsupported' }
  | { kind: 'failed' }

/** 校验并解析 daemon 对 `account.attach` 的返回值。 */
function parseAccountAttachResult(value: unknown): AccountAttachResult | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null
  const { status, accountId, clientId } = value as Record<string, unknown>
  if (
    status !== 'attached' &&
    status !== 'already_signed_in' &&
    status !== 'other_account' &&
    status !== 'unsupported'
  ) {
    return null
  }
  if (accountId !== null && !isAccountId(accountId)) return null
  if (clientId !== null && !isClientId(clientId)) return null
  return { status, accountId, clientId }
}

/** How often a computer with the account's pairing key looks for hosts it is not on yet. */
const ACCOUNT_PAIR_MS = 30_000
/** When a host that turned the proof down is tried again: it may have got the key or an update. */
const UNPROVEN_MS = 10 * 60_000

export class ClientAccount {
  private accountPairing = false
  private accountPairTimer: ReturnType<typeof setInterval> | null = null
  /** When each host turned this computer's proof down, by relay id. */
  private readonly unproven = new Map<string, number>()

  constructor(
    private readonly options: Pick<
      HostClientOptions,
      | 'account'
      | 'accountKey'
      | 'accountPairMs'
      | 'browser'
      | 'changed'
      | 'client'
      | 'daemonAccount'
      | 'hosts'
      | 'log'
      | 'name'
      | 'now'
      | 'ownKey'
      | 'relay'
    >,
    private readonly core: ClientCore,
    private readonly parts: Pick<
      ClientParts,
      'accountHosts' | 'dataLanes' | 'pairings' | 'syncRelay'
    >,
  ) {}

  /** The Kettu account this computer is signed in to now, null for none. */
  account(): string | null {
    return this.options.account?.() ?? null
  }

  /**
   * Looks through the account's hosts now and then every `accountPairMs`, unless that is null or
   * it already does.
   */
  startPairing(): void {
    const pairEvery =
      this.options.accountPairMs === undefined ? ACCOUNT_PAIR_MS : this.options.accountPairMs
    if (pairEvery !== null && !this.accountPairTimer) {
      this.accountPairTimer = setInterval(() => void this.pairAccount(), pairEvery)
      this.accountPairTimer.unref?.()
      void this.pairAccount()
    }
  }

  private now(): number {
    return (this.options.now ?? Date.now)()
  }

  /** The client stops: the account's hosts are looked through no more. */
  stop(): void {
    if (this.accountPairTimer) clearInterval(this.accountPairTimer)
    this.accountPairTimer = null
  }

  /** This computer signed in to another account, or out: each host is kept or folded for it. */
  accountChanged(): void {
    if (this.core.stopped) return
    for (const host of this.options.hosts.list()) {
      if (this.parts.syncRelay.folded(host)) this.parts.dataLanes.closeDataLane(host.id)
    }
    for (const link of this.core.links.values()) link.accountChanged()
    this.unproven.clear()
    void this.pairAccount()
  }

  /**
   * Adds this computer to each host of the account the relay lists that it is not on yet, by the
   * account's pairing key alone: both sides prove they hold it, and nobody is asked. A host the
   * user forgot here, or that removed this computer, is left for them to add again. The hosts of
   * the account sync goes by are added in the same way, by that account's key.
   */
  async pairAccount(): Promise<void> {
    if (this.core.stopped || this.accountPairing) return
    const mine = (): boolean => !!this.options.accountKey?.() && !!this.options.relay?.token()
    const syncs = (): boolean => !!this.parts.syncRelay.relay()?.key
    if (!mine() && !syncs()) return
    this.accountPairing = true
    try {
      const ownKey = (await this.options.ownKey?.().catch(() => null)) ?? null
      const listed = await this.parts.accountHosts.accountHosts(ownKey)
      if (listed.state !== 'ok') return
      const known = new Set(this.options.hosts.list().map((host) => host.publicKey))
      for (const found of listed.hosts) {
        if (this.core.stopped) return
        if (!(found.sync ? syncs() : mine())) continue
        // A relay of the user's own lists hosts by its key, whatever account they are on.
        if ((found.ownRelay && !found.sync) || known.has(found.publicKey)) continue
        const refusedAt = this.unproven.get(found.relayId)
        if (refusedAt !== undefined && this.now() - refusedAt < UNPROVEN_MS) continue
        const id = await deviceId(new Uint8Array(Buffer.from(found.publicKey, 'base64')))
        if (this.options.hosts.wasForgotten(id)) continue
        const failure = await this.parts.pairings.pairUnattended(found)
        if (failure === null) {
          this.options.log('info', `Added this computer to host ${id} of the same account`)
          this.options.changed()
        } else if (failure !== 'busy' && failure !== 'unreachable' && failure !== 'host_offline') {
          this.unproven.set(found.relayId, this.now())
        }
      }
    } catch (error) {
      this.options.log('warn', `Could not pair with the account's hosts: ${String(error)}`)
    } finally {
      this.accountPairing = false
    }
  }

  /** 判断当前 welcome 是否属于一台需要代签发挂载账号的未登录 daemon（豁免纯自建中继）。 */
  needsDaemonAttach(welcome: Welcome): boolean {
    return (
      this.options.daemonAccount !== undefined &&
      this.account() !== null &&
      welcome.account === undefined &&
      welcome.daemon !== undefined &&
      !welcome.daemon.ownRelayOnly &&
      welcome.features.includes(ACCOUNT_ATTACH_FEATURE)
    )
  }

  /** 在配对/SSH 新加阶段（尚未交接给 HostLink）向未登录 daemon 代签发并挂载账号凭证。 */
  attachDaemonOnSession(
    session: HostSession,
    welcome: Welcome,
    mode: DaemonDelegationMode,
  ): Promise<DaemonAttachOutcome> {
    return this.attachDaemonWith(
      (method, params, timeoutMs) => session.callBeforeAdopt(method, params, timeoutMs),
      welcome,
      mode,
    )
  }

  /**
   * 核心代签发与挂载编排：
   * 1) 向父进程申请独立 kettu-daemon 凭证；
   * 2) 经加密通道发送 `account.attach`；
   * 3) 若挂载失败、超额、并发撞车或遇他账号，立即调用 revoke 回收已签发凭证，杜绝僵尸占用。
   */
  async attachDaemonWith(
    call: (
      method: string,
      params: unknown,
      timeoutMs: number,
    ) => Promise<{ result: unknown } | { error: string }>,
    welcome: Welcome,
    mode: DaemonDelegationMode,
  ): Promise<DaemonAttachOutcome> {
    const bridge = this.options.daemonAccount
    if (!bridge || !welcome.daemon) return { kind: 'unsupported' }
    let delegated: DelegateDaemonAnswer
    try {
      delegated = await bridge.delegate(welcome.daemon.clientInfo, mode)
    } catch {
      return { kind: 'failed' }
    }
    if (!delegated.ok) {
      if (delegated.reason === 'device_limit') {
        const detail =
          delegated.devices !== undefined && delegated.maxDevices !== undefined
            ? `${delegated.devices}/${delegated.maxDevices}`
            : undefined
        return detail ? { kind: 'device_limit', detail } : { kind: 'device_limit' }
      }
      if (delegated.reason === 'signed_out') return { kind: 'signed_out' }
      return { kind: 'failed' }
    }
    const answer = await call(
      'account.attach',
      {
        account: delegated.account,
        subscription: delegated.subscription,
        refreshToken: delegated.refreshToken,
      },
      ACCOUNT_ATTACH_TIMEOUT_MS,
    )
    if ('error' in answer) {
      bridge.revoke(delegated.refreshToken)
      this.options.log('warn', `Could not attach account to daemon: ${answer.error}`)
      return answer.error === 'unknown_method' ? { kind: 'unsupported' } : { kind: 'failed' }
    }
    const parsed = parseAccountAttachResult(answer.result)
    if (!parsed) {
      bridge.revoke(delegated.refreshToken)
      this.options.log('warn', 'Daemon answered account.attach with an unreadable result')
      return { kind: 'failed' }
    }
    if (parsed.status === 'attached') {
      bridge.check()
      return {
        kind: 'attached',
        account: delegated.account.id,
        clientId: delegated.familyId,
      }
    }
    // 只要不是本次新建写入，立即撤销本次多签发的 token，归还设备额度。
    bridge.revoke(delegated.refreshToken)
    if (parsed.status === 'already_signed_in') {
      return {
        kind: 'already_signed_in',
        account: parsed.accountId ?? delegated.account.id,
        ...(parsed.clientId ? { clientId: parsed.clientId } : {}),
      }
    }
    if (parsed.status === 'other_account') {
      return { kind: 'other_account', accountId: parsed.accountId }
    }
    return { kind: 'unsupported' }
  }

  /** `host`: the one it is for, which hears of the account it is on. */
  hello(model?: string, host?: Pick<KnownHost, 'account'> | null): Hello {
    const hello: Hello = {
      type: 'hello',
      protocol: { min: MIN_PROTOCOL_VERSION, max: PROTOCOL_VERSION },
      client: this.options.client,
      // Main runs the browser calls of the turns this computer sends; pages expand digested tools on demand.
      features: [
        ...(this.options.browser !== false ? [BROWSER_FEATURE] : []),
        IMAGE_REFS_FEATURE,
        TOOL_DIGESTS_FEATURE,
        TOOL_OUTPUT_APPEND_FEATURE,
        STRUCTURED_DIFF_FEATURE,
        RESPONSE_STREAM_FEATURE,
        PLUGIN_PAGES_FEATURE,
        PLUGIN_FRAMES_FEATURE,
        PLUGIN_AGENTS_FEATURE,
        ...(this.options.relay?.regions ? [REGIONS_CHANNEL_FEATURE] : []),
      ],
    }
    const account = this.parts.syncRelay.accountFor(host)
    if (account !== null) hello.account = account
    if (model === undefined) return hello
    const name = normalizeDeviceName(this.options.name()) ?? PRODUCT_NAME
    return { ...hello, device: { name, model: isDeviceModel(model) ? model : '' } }
  }
}
