// Signing in and out, the account the agent reports, and the plan Antigravity names.

import { methods } from '@agentclientprotocol/sdk/unstable'
import { compareVersions } from '../../../../common/node/versions'
import { AgentRequestError, type SignInClient } from '../../connection'
import { t } from '../../i18n'
import {
  ANTIGRAVITY_TIER_VERSION,
  antigravityTier,
  antigravityTierMultiple,
  antigravityTierSignIn,
} from '../../vendor-usage/antigravity'
import { mapReportedAuthStatus } from '../mapper'
import { DELEGATED_SIGN_IN, delegatedSignInStart } from '../sign-in'
import type { AcpDeps } from './deps'
import type { AcpCore } from './core'

export class AcpAuth {
  /** The sign-in in progress, which the next `authenticate` written out runs for. */
  private signIn: SignInClient | null = null
  /** The sign-in each `authenticate` in flight runs for, by its JSON-RPC id as a string. */
  private readonly signInRequests = new Map<string, SignInClient>()

  constructor(
    private readonly deps: Pick<AcpDeps, 'hooks'>,
    private readonly core: AcpCore,
  ) {}

  async authenticate(methodId: string, client?: SignInClient): Promise<void> {
    const options = client
      ? { cancellationSignal: client.signal, stopWaitingOnCancel: true }
      : undefined
    const request = (meta?: Record<string, unknown>) =>
      this.core.call(() =>
        this.core.connection.agent.request(
          methods.agent.authenticate,
          meta ? { methodId, _meta: meta } : { methodId },
          options,
        ),
      )
    this.signIn = client ?? null
    try {
      if (methodId !== DELEGATED_SIGN_IN || !client) {
        this.readPlan((await request())._meta)
        return
      }
      // Mistral Vibe: `start` answers with the page and an attempt; `complete` waits for the
      // browser to finish it.
      const started = delegatedSignInStart(await request({ action: 'start' }))
      if (!started) throw new AgentRequestError('agent_error', t('agent.noSignInPage'))
      client.openLink(started.url)
      await request({ action: 'complete', attemptId: started.attemptId })
    } finally {
      if (this.signIn === client) this.signIn = null
      for (const [id, signIn] of this.signInRequests) {
        if (signIn === client) this.signInRequests.delete(id)
      }
    }
  }

  async readAuthStatus(): Promise<void> {
    const response = await this.core.call(() =>
      this.core.connection.agent.request(methods.agent.auth.status, {}),
    )
    const status = mapReportedAuthStatus(response)
    if (!status) {
      this.deps.hooks.ignored(null, 'auth/status with an unknown shape')
      return
    }
    this.deps.hooks.authState?.(status.state)
    if (status.account) this.deps.hooks.account(status.account)
  }

  /**
   * Google Antigravity names its plan in the `_meta` of its sign-in's and sessions' answers while
   * signed in with Google, and none on an API key or a cloud project; the plan's id shows which
   * Google sign-in it is.
   */
  readPlan(meta: unknown): void {
    if (this.deps.hooks.agentId !== 'antigravity') return
    if (
      this.core.version === null ||
      compareVersions(this.core.version, ANTIGRAVITY_TIER_VERSION) < 0
    )
      return
    const plan = antigravityTier(meta)
    const tier = antigravityTierMultiple(meta)
    if (plan) {
      this.deps.hooks.account({
        kind: 'account',
        label: plan,
        email: null,
        ...(tier ? { tier } : {}),
      })
    }
    this.deps.hooks.signInShown?.(plan ? antigravityTierSignIn(meta) : null)
  }

  async logout(): Promise<void> {
    await this.core.call(() => this.core.connection.agent.request(methods.agent.logout, {}))
  }

  /** Whether a sign-in runs on some client. */
  signingIn(): boolean {
    return this.signIn !== null
  }

  /** Ties request `id` to the sign-in running as it is sent. */
  noteSignInRequest(id: string): void {
    if (this.signIn) this.signInRequests.set(id, this.signIn)
  }

  /** The sign-in that sent request `id`. */
  signInFor(id: string): SignInClient | undefined {
    return this.signInRequests.get(id)
  }
}
