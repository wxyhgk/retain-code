// Signing in a daemon a link reaches that is signed in to no account, in the background and with
// backoff, through the link's session.

import type { Welcome } from '@shared/remote/protocol'
import type { HostLink } from './host-link'
import type { HostSession } from './session'

/** 存量未登录 daemon 后台静默补登失败后的指数退避间隔（毫秒）。 */
const DAEMON_BACKFILL_RETRY_MS: readonly number[] = [30_000, 120_000, 600_000, 3_600_000]

export class LinkDaemonAttach {
  /** 存量未登录 daemon 后台静默补登的单飞锁与退避状态。 */
  private daemonAttaching = false
  private daemonAttachFailures = 0
  private daemonAttachNextAt = 0
  private daemonAttachTimer: ReturnType<typeof setTimeout> | null = null

  constructor(private readonly link: HostLink) {}

  clearDaemonAttachTimer(): void {
    if (this.daemonAttachTimer) clearTimeout(this.daemonAttachTimer)
    this.daemonAttachTimer = null
  }

  resetDaemonAttachBackoff(): void {
    this.clearDaemonAttachTimer()
    this.daemonAttachFailures = 0
    this.daemonAttachNextAt = 0
  }

  scheduleDaemonAttach(session: HostSession, welcome: Welcome): void {
    if (this.link.closed || this.daemonAttaching || this.link.session !== session || !session.open)
      return
    if (this.daemonAttachNextAt === Infinity) return
    const now = (this.link.client.options.now ?? Date.now)()
    const wait = this.daemonAttachNextAt - now
    if (wait <= 0) {
      void this.backfillDaemon(session, welcome)
      return
    }
    if (this.daemonAttachTimer) return
    this.daemonAttachTimer = setTimeout(() => {
      this.daemonAttachTimer = null
      const current = this.link.session
      if (current === session && current.open && current.welcome) {
        if (this.link.client.needsDaemonAttach(current.welcome)) {
          void this.backfillDaemon(current, current.welcome)
        }
      }
    }, wait)
    this.daemonAttachTimer.unref?.()
  }

  /** 对存量已配对的未登录 daemon 静默执行 existing 模式补登，失败按退避重试且不断连。 */
  private async backfillDaemon(session: HostSession, welcome: Welcome): Promise<void> {
    if (this.link.closed || this.daemonAttaching || this.link.session !== session || !session.open)
      return
    this.daemonAttaching = true
    let shouldReschedule = false
    try {
      const outcome = await this.link.client.attachDaemonWith(
        (method, params, timeoutMs) => this.link.call(method, params, timeoutMs),
        welcome,
        'existing',
      )
      if (this.link.closed || this.link.session !== session) return
      if (outcome.kind === 'attached' || outcome.kind === 'already_signed_in') {
        this.resetDaemonAttachBackoff()
        const updatedWelcome: Welcome = {
          ...welcome,
          account: outcome.account,
          ...(outcome.clientId ? { clientId: outcome.clientId } : {}),
        }
        session.welcome = updatedWelcome
        this.link.client.options.hosts.update(this.link.id, {
          account: outcome.account,
          ...(outcome.clientId ? { clientId: outcome.clientId } : {}),
          otherAccount: undefined,
        })
        this.link.client.options.changed()
        return
      }
      if (outcome.kind === 'other_account') {
        this.daemonAttachNextAt = Infinity
        const currentAccount = this.link.client.account()
        this.link.client.options.hosts.update(this.link.id, {
          ...(outcome.accountId ? { account: outcome.accountId } : {}),
          ...(currentAccount ? { otherAccount: currentAccount } : {}),
        })
        this.link.accountChanged()
        return
      }
      if (
        outcome.kind === 'device_limit' ||
        outcome.kind === 'unsupported' ||
        outcome.kind === 'signed_out'
      ) {
        // 存量达到硬顶或超出迁移窗口期时，本连接周期内停止重复请求，但保持既有连接不断开。
        this.daemonAttachNextAt = Infinity
        return
      }
      const delay =
        DAEMON_BACKFILL_RETRY_MS[
          Math.min(this.daemonAttachFailures, DAEMON_BACKFILL_RETRY_MS.length - 1)
        ]!
      this.daemonAttachFailures++
      this.daemonAttachNextAt = (this.link.client.options.now ?? Date.now)() + delay
      shouldReschedule = true
    } finally {
      this.daemonAttaching = false
      if (shouldReschedule) this.scheduleDaemonAttach(session, welcome)
    }
  }
}
