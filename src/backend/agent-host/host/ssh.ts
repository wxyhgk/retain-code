// The Managed SSH servers tools, with the vault and secrets main sends.

import type { SshSecretsPush, SshVaultSnapshot } from '@shared/ssh-vault'
import { invalidParams } from '../errors'
import { SshTools } from '../ssh/tools'
import type { HostCore } from './core'
import type { HostOptions } from './options'
import type { HandlersOf, HostParts } from './parts'
import { SshSignIns } from '../ssh/sign-in'
import { botSshDeps } from './bot-ssh'

export class HostSsh {
  /** Managed SSH Servers tool group, pool, and lease manager. */
  private _sshTools!: SshTools
  private _sshVault: SshVaultSnapshot = {
    enabled: false,
    servers: [],
    credentials: [],
    plainTextSecrets: false,
  }
  sshSecrets: SshSecretsPush = { byId: {}, plainText: false }

  /** The Add server dialog's checks in flight, by request id, so a closed dialog can stop one. */
  readonly sshDraftProbes = new Map<string, AbortController>()

  sshSignIns!: SshSignIns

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
      ...botSshDeps(() => ({ bots: this.parts.bots.bots, sessions: this.core.sessions })),
      tell: (sessionId, text) =>
        this.core.sessions.sendCardAnswer(sessionId, text).catch((error: unknown) => {
          log('warn', `Could not tell a session about its SSH card: ${(error as Error).message}`)
        }),
      outcomeSettled: (sessionId) => this.core.sessions.sshOutcomeSettled(sessionId),
      signIn: (sessionId) => this.sshSignIns.forSession(sessionId),
      systemTransport: { dataPath: options.userDataPath },
    })
    this.sshSignIns = new SshSignIns({
      send: (portIds, event) => this.core.hub.send(portIds, event),
      attended: (sessionId) => this.core.sessions.turnOrigin(sessionId) === 'owner',
      ports: (sessionId) => {
        // Windows of this computer, and the desktop app of paired ones; a phone shows no dialog.
        const able = this.core.hub.interactivePorts().filter((id) => {
          const device = this.core.hub.deviceOf(id)
          return this.core.hub.isUserPort(id) && (device === null || device.browser === true)
        })
        const showing = new Set(this.core.sessions.showing(sessionId))
        return {
          first: able.filter((id) => showing.has(id)),
          others: able.filter((id) => !showing.has(id)),
        }
      },
    })
  }

  /** Updates the host-local Managed SSH vault snapshot; turning off immediately disconnects all sessions. */
  setSshVault(vault: SshVaultSnapshot): void {
    const prev = this.sshVault
    this._sshVault = vault
    if (prev.enabled && !vault.enabled) {
      this.sshTools.disconnectAll()
      this.core.sessions.endSshAsks()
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
        next.jumpServerId !== oldServer.jumpServerId ||
        next.proxyJump !== oldServer.proxyJump ||
        hostKeyChanged
      ) {
        invalidated.push(oldServer.id)
      }
    }
    if (invalidated.length > 0) {
      this.sshTools.onVaultServersInvalidated(invalidated)
    }
  }

  /** Replaces Managed SSH secret material in memory (never written by agent-host or sent to clients). */
  setSshSecrets(secrets: SshSecretsPush): void {
    this.sshSecrets = secrets
  }

  handlers(): HandlersOf<`ssh.${string}`> {
    return {
      'ssh.listLeases': (params) => this._sshTools.leases.listActive(params?.sessionId),
      'ssh.revokeLease': (params) => {
        if (!params.all && !params.leaseId) {
          throw invalidParams('leaseId or all: true is required')
        }
        return { revoked: this.sshTools.revokeLeasesFromUi(params) }
      },
      'ssh.listForwards': (params) => this._sshTools.portForwards.list(params?.sessionId),
      'ssh.stopForward': ({ id, sessionId, all }) => ({
        stopped: this._sshTools.stopForwardsFromUi({ id, sessionId, all }),
      }),
      'ssh.probeServers': async ({ serverIds, signIn }, ctx) => {
        const snap = this.sshVault
        const targets = serverIds
          .map((id) => snap.servers.find((s) => s.id === id))
          .filter((s): s is NonNullable<typeof s> => Boolean(s))
        const results = await this.sshTools.pool.probeServers(
          targets,
          snap.servers,
          snap.credentials,
          this.sshSecrets,
          signIn ? this.sshSignIns.forPort(ctx.portId) : undefined,
        )
        if (results.length > 0) {
          this.options.send({ type: 'host:ssh-probe-results', results })
        }
        return results
      },
      'ssh.probeDraft': async (params, ctx) => {
        this.sshDraftProbes.get(params.requestId)?.abort()
        const controller = new AbortController()
        this.sshDraftProbes.set(params.requestId, controller)
        try {
          const snap = this.sshVault
          const { probeSshDraft } = await import('../ssh/draft-probe')
          return await probeSshDraft(params, {
            servers: snap.servers,
            credentials: snap.credentials,
            secrets: this.sshSecrets,
            signal: controller.signal,
            signIn: params.signIn ? this.sshSignIns.forPort(ctx.portId) : undefined,
            dataPath: this.options.userDataPath,
          })
        } finally {
          if (this.sshDraftProbes.get(params.requestId) === controller) {
            this.sshDraftProbes.delete(params.requestId)
          }
        }
      },
      'ssh.cancelDraftProbe': ({ requestId }) => {
        this.sshDraftProbes.get(requestId)?.abort()
        this.sshDraftProbes.delete(requestId)
      },
      'ssh.claimSignIn': ({ askId }, { portId }) => ({
        taken: this.core.hub.isUserPort(portId) && this.sshSignIns.claim(portId, askId),
      }),
      'ssh.answerSignIn': ({ askId, round, answers }, { portId }) => ({
        accepted: this.sshSignIns.answer(portId, askId, round, answers),
      }),
      'ssh.listKeyFiles': async () => (await import('../ssh/local-keys')).listLocalSshKeyFiles(),
      'ssh.listAgentKeys': async (params) =>
        (await import('../ssh/local-keys')).listSshAgentKeys(params),
    }
  }
}
