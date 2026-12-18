// The Managed SSH servers tools, with the vault and secrets main sends.

import type { SshSecretsPush, SshVaultSnapshot } from '@shared/ssh-vault'
import { HostError } from '../errors'
import { SshTools } from '../ssh/tools'
import type { HostCore } from './core'
import type { HostOptions } from './options'
import type { HandlersOf, HostParts } from './parts'

export class HostSsh {
  /** Managed SSH Servers tool group, pool, and lease manager. */
  private _sshTools!: SshTools
  private _sshVault: SshVaultSnapshot = {
    enabled: false,
    servers: [],
    credentials: [],
    plainTextSecrets: false,
  }
  private sshSecrets: SshSecretsPush = { byId: {}, plainText: false }

  constructor(
    private readonly options: HostOptions,
    private readonly core: HostCore,
    private readonly parts: Pick<HostParts, 'bots' | 'settings'>,
  ) {}

  get sshTools(): SshTools {
    return this._sshTools
  }

  get sshVault(): SshVaultSnapshot {
    return this._sshVault
  }

  /** Builds `sshTools`. */
  build(): void {
    const { options } = this
    const log = this.core.diagnostics.log.bind(this.core.diagnostics)
    this._sshTools = new SshTools({
      hostName: () => this.parts.settings.localHostName() || 'This computer',
      vault: () => this._sshVault,
      secrets: () => this.sshSecrets,
      sessionMode: (sessionId) => this.core.sessions.sshSessionMode(sessionId),
      askAccess: (sessionId, draft) => this.core.sessions.sshAccessAsked(sessionId, draft),
      settleAccess: (sessionId, entryId, outcome, device) =>
        this.core.sessions.sshAccessSettled(sessionId, entryId, outcome, device),
      markLeaseRevokedOnEntry: (sessionId, leaseId, closed) =>
        this.core.sessions.sshLeaseRevoked(sessionId, leaseId, closed),
      askExec: (sessionId, draft) => this.core.sessions.sshExecAsked(sessionId, draft),
      recordExecDirect: (sessionId, draft) => this.core.sessions.sshExecDirect(sessionId, draft),
      updateExec: (sessionId, entryId, changes) =>
        this.core.sessions.sshExecUpdated(sessionId, entryId, changes),
      askRollout: (sessionId, entryId) => this.core.sessions.sshRolloutAsked(sessionId, entryId),
      recordAlert: (sessionId, draft) => this.core.sessions.sshAlertRecorded(sessionId, draft),
      audit: (record) => this.options.send({ type: 'host:ssh-audit', record }),
      onLeasesChanged: (leases) => this.core.hub.broadcast({ type: 'ssh.leases', leases }),
      onForwardsChanged: (forwards) => this.core.hub.broadcast({ type: 'ssh.forwards', forwards }),
      botGrants: (sessionId) => {
        const ref = this.core.sessions.botRefOf(sessionId)
        return ref ? this.parts.bots.bots.sshGrantsFor(ref, sessionId) : null
      },
      askBotAccess: (sessionId, draft) => {
        const ref = this.core.sessions.botRefOf(sessionId)
        if (!ref) return null
        const { botName } = this.parts.bots.bots.sshGrantsFor(ref, sessionId)
        return this.core.sessions.botSshAccessAsked(
          sessionId,
          { ...draft, botId: ref.botId, botName },
          this.parts.bots.bots.accessWaitMs(ref, sessionId),
        )
      },
      grantBotAccess: async (sessionId, grant) => {
        const ref = this.core.sessions.botRefOf(sessionId)
        if (!ref) throw new HostError('forbidden', 'This session is not a Bot session.')
        await this.parts.bots.bots.grantSsh(ref, sessionId, grant)
      },
      tell: (sessionId, text) => {
        this.core.sessions.sendCardAnswer(sessionId, text).catch((error: unknown) => {
          log('warn', `Could not tell a session about its SSH card: ${(error as Error).message}`)
        })
      },
      systemTransport: { dataPath: options.userDataPath },
    })
  }

  /** Updates the host-local Managed SSH vault snapshot; turning off immediately disconnects all sessions. */
  setSshVault(vault: SshVaultSnapshot): void {
    const prev = this._sshVault
    this._sshVault = vault
    if (prev.enabled && !vault.enabled) {
      this._sshTools.disconnectAll()
      return
    }
    // Tear down active connections and tunnels when a server is removed or its endpoint, sign-in,
    // credential, or previously trusted host key changes.
    const nextById = new Map(vault.servers.filter((s) => !s.deletedAt).map((s) => [s.id, s]))
    const invalidated: string[] = []
    for (const oldServer of prev.servers) {
      const next = nextById.get(oldServer.id)
      const hostKeyChanged =
        oldServer.hostKey !== undefined &&
        next?.hostKey?.fingerprint !== oldServer.hostKey.fingerprint
      if (
        !next ||
        next.host !== oldServer.host ||
        next.port !== oldServer.port ||
        next.username !== oldServer.username ||
        next.signIn !== oldServer.signIn ||
        next.credentialId !== oldServer.credentialId ||
        hostKeyChanged
      ) {
        invalidated.push(oldServer.id)
      }
    }
    if (invalidated.length > 0) {
      this._sshTools.onVaultServersInvalidated(invalidated)
    }
  }

  /** Replaces Managed SSH secret material in memory (never written by agent-host or sent to clients). */
  setSshSecrets(secrets: SshSecretsPush): void {
    this.sshSecrets = secrets
  }

  handlers(): HandlersOf<`ssh.${string}`> {
    return {
      'ssh.listLeases': (params) => this._sshTools.leases.listActive(params?.sessionId),
      'ssh.revokeLease': ({ leaseId, all }) => {
        if (all) return { revoked: this._sshTools.leases.revokeAll().length }
        if (!leaseId) return { revoked: 0 }
        return { revoked: this._sshTools.leases.revoke(leaseId) ? 1 : 0 }
      },
      'ssh.listForwards': (params) => this._sshTools.portForwards.list(params?.sessionId),
      'ssh.stopForward': ({ id, sessionId, all }) => ({
        stopped: this._sshTools.stopForwardsFromUi({ id, sessionId, all }),
      }),
      'ssh.probeServers': async ({ serverIds }) => {
        const snap = this._sshVault
        const targets = serverIds
          .map((id) => snap.servers.find((s) => s.id === id))
          .filter((s): s is NonNullable<typeof s> => Boolean(s))
        const results = await this._sshTools.pool.probeServers(
          targets,
          snap.servers,
          snap.credentials,
          this.sshSecrets,
        )
        if (results.length > 0) {
          this.options.send({ type: 'host:ssh-probe-results', results })
        }
        return results
      },
    }
  }
}
