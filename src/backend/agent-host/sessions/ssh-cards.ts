// Cards for Managed SSH: access to servers, commands to run, and going on after a canary. Each waits
// here under its session and entry until it is answered, its time is up or its session ends.

import { ALREADY_ANSWERED } from '@shared/agent-host'
import { SSH_APPROVAL_WAIT_MS, type SshLeaseDurationMinutes } from '@shared/ssh-vault'
import type { FromDevice, ThreadEntry } from '@shared/thread'
import { agentEntryBefore } from '../artifacts/entries'
import { HostError, notFound } from '../errors'
import { t } from '../i18n'
import type {
  SshAccessAnswer,
  SshAccessAskDraft,
  SshAlertDraft,
  SshExecAnswer,
  SshExecAskDraft,
  SshRolloutAnswer,
} from '../ssh/tools'
import type { SessionManagerDeps } from './deps'
import type { Live } from './live'
import type { SessionCore } from './core'
import type { SessionParts } from './parts'

export class SessionSshCards {
  /** Pending Managed SSH access lease cards, indexed by entry id. */
  readonly sshAccessWaits = new Map<string, (answer: SshAccessAnswer) => void>()
  /** Pending Managed SSH command execution cards, indexed by entry id. */
  readonly sshExecWaits = new Map<string, (answer: SshExecAnswer) => void>()
  /** Pending Managed SSH canary rollout continuation cards, indexed by entry id. */
  readonly sshRolloutWaits = new Map<string, (answer: SshRolloutAnswer) => void>()

  constructor(
    private readonly deps: Pick<SessionManagerDeps, 'events'>,
    private readonly core: SessionCore,
    private readonly parts: Pick<SessionParts, 'activity' | 'botSessions' | 'permissions'>,
  ) {}

  sshWaitKey(sessionId: string, entryId: string): string {
    return `${sessionId}:${entryId}`
  }

  /** Prompts Card 1: session-scoped Managed SSH access lease request. */
  sshAccessAsked(
    sessionId: string,
    draft: SshAccessAskDraft,
    waitMs = SSH_APPROVAL_WAIT_MS,
  ): { entryId: string; answer: Promise<SshAccessAnswer> } | null {
    const live = this.core.live.get(sessionId)
    if (!live) return null
    const entry: Extract<ThreadEntry, { kind: 'ssh_access' }> = {
      kind: 'ssh_access',
      id: this.core.nextId(live),
      ...draft,
      expiresAt: this.core.now() + waitMs,
      outcome: null,
      after: agentEntryBefore(live.thread),
    }
    live.origins.set(`ssh-access:${entry.id}`, entry.id)
    this.core.emit(live, [{ op: 'entry.add', entry }])
    const status = live.thread.session.status
    if (status === 'running' || status === 'ready') {
      this.core.update(live, { status: 'awaiting_permission' })
    }
    this.core.touch(live.id)
    this.parts.activity.updateBadge()
    const body = t('attention.sshAccess', { count: draft.targets.length })
    this.deps.events.attention(live.id, 'permission', this.core.titleOf(live), body, {
      id: entry.id,
    })
    const waitKey = this.sshWaitKey(sessionId, entry.id)
    const answer = new Promise<SshAccessAnswer>((resolve) => {
      const timer = setTimeout(
        () => this.settleSshAccessWait(sessionId, entry.id, { decision: 'expired' }),
        waitMs,
      )
      this.sshAccessWaits.set(waitKey, (given) => {
        clearTimeout(timer)
        resolve(given)
      })
    })
    return { entryId: entry.id, answer }
  }

  answerSshAccess(
    sessionId: string,
    entryId: string,
    decision: 'allow' | 'allow_readonly' | 'deny',
    durationMinutes?: SshLeaseDurationMinutes,
    device?: FromDevice,
  ): void {
    this.core.recordOf(sessionId)
    const live = this.core.live.get(sessionId)
    const entry = live?.thread.byId[entryId]
    if (!live || entry?.kind !== 'ssh_access') {
      throw notFound(t('session.waiting.ssh.gone'))
    }
    const waitKey = this.sshWaitKey(sessionId, entryId)
    if (entry.outcome !== null || !this.sshAccessWaits.has(waitKey)) {
      throw new HostError('not_found', t('session.waiting.ssh.answered'), {
        reason: ALREADY_ANSWERED,
        device: entry.device ?? null,
      })
    }
    if (entry.expiresAt !== null && this.core.now() >= entry.expiresAt) {
      this.settleSshAccessWait(sessionId, entryId, { decision: 'expired' })
      throw new HostError('not_found', t('session.waiting.ssh.answered'), {
        reason: ALREADY_ANSWERED,
        device: entry.device ?? null,
      })
    }
    if (decision === 'deny') {
      this.settleSshAccessWait(sessionId, entryId, { decision: 'deny', device })
      return
    }
    this.settleSshAccessWait(sessionId, entryId, {
      decision,
      durationMinutes: durationMinutes ?? entry.defaultDurationMinutes,
      device,
    })
  }

  sshAccessSettled(
    sessionId: string,
    entryId: string,
    outcome: Extract<ThreadEntry, { kind: 'ssh_access' }>['outcome'],
    device?: FromDevice,
  ): void {
    const live = this.core.live.get(sessionId)
    if (!live || live.thread.byId[entryId]?.kind !== 'ssh_access') return
    live.origins.delete(`ssh-access:${entryId}`)
    live.lateCards.delete(entryId)
    this.core.emit(live, [
      {
        op: 'entry.update',
        id: entryId,
        changes: { outcome, ...(device ? { device } : {}) },
      },
    ])
    this.parts.permissions.stopWaiting(live)
    this.core.touch(live.id)
    this.parts.activity.updateBadge()
  }

  /** An SSH card's outcome reached the session, or never will: its work may be done now. */
  sshOutcomeSettled(sessionId: string): void {
    this.core.touch(sessionId)
    this.parts.botSessions.refreshSessionRelease(sessionId)
  }

  sshLeaseRevoked(sessionId: string, leaseId: string, closedConnections: number): void {
    const live = this.core.live.get(sessionId)
    if (!live) return
    for (const id of live.thread.order) {
      const entry = live.thread.byId[id]
      if (
        entry?.kind === 'ssh_access' &&
        entry.outcome?.kind === 'granted' &&
        entry.outcome.leaseId === leaseId
      ) {
        this.core.emit(live, [
          {
            op: 'entry.update',
            id,
            changes: {
              outcome: {
                ...entry.outcome,
                revoked: true,
                closedConnections,
              },
            },
          },
        ])
      }
    }
  }

  /** Prompts Card 2: Managed SSH command execution approval. */
  sshExecAsked(
    sessionId: string,
    draft: SshExecAskDraft,
    waitMs = SSH_APPROVAL_WAIT_MS,
  ): { entryId: string; answer: Promise<SshExecAnswer> } | null {
    const live = this.core.live.get(sessionId)
    if (!live) return null
    const entry: Extract<ThreadEntry, { kind: 'ssh_exec' }> = {
      kind: 'ssh_exec',
      id: this.core.nextId(live),
      ...draft,
      expiresAt: this.core.now() + waitMs,
      phase: 'pending_exec',
      outcome: null,
      after: agentEntryBefore(live.thread),
    }
    live.origins.set(`ssh-exec:${entry.id}`, entry.id)
    this.core.emit(live, [{ op: 'entry.add', entry }])
    const status = live.thread.session.status
    if (status === 'running' || status === 'ready') {
      this.core.update(live, { status: 'awaiting_permission' })
    }
    this.core.touch(live.id)
    this.parts.activity.updateBadge()
    // Keep lock-screen push body redacted (counts + tier only, never the raw command).
    const body = draft.hasProduction
      ? t('attention.sshExecProd', { count: draft.targets.length })
      : t('attention.sshExec', { count: draft.targets.length })
    this.deps.events.attention(live.id, 'permission', this.core.titleOf(live), body, {
      id: entry.id,
    })
    const waitKey = this.sshWaitKey(sessionId, entry.id)
    const answer = new Promise<SshExecAnswer>((resolve) => {
      const timer = setTimeout(
        () => this.settleSshExecWait(sessionId, entry.id, { decision: 'expired' }),
        waitMs,
      )
      this.sshExecWaits.set(waitKey, (given) => {
        clearTimeout(timer)
        resolve(given)
      })
    })
    return { entryId: entry.id, answer }
  }

  sshExecDirect(sessionId: string, draft: SshExecAskDraft): string | null {
    const live = this.core.live.get(sessionId)
    if (!live) return null
    const entry: Extract<ThreadEntry, { kind: 'ssh_exec' }> = {
      kind: 'ssh_exec',
      id: this.core.nextId(live),
      ...draft,
      expiresAt: null,
      phase: 'rolling',
      progress: { completed: 0, total: draft.targets.length },
      outcome: null,
      after: agentEntryBefore(live.thread),
    }
    this.core.emit(live, [{ op: 'entry.add', entry }])
    return entry.id
  }

  sshExecUpdated(
    sessionId: string,
    entryId: string,
    changes: Partial<
      Pick<
        Extract<ThreadEntry, { kind: 'ssh_exec' }>,
        'phase' | 'canaryResult' | 'progress' | 'expiresAt' | 'outcome' | 'device'
      >
    >,
  ): void {
    const live = this.core.live.get(sessionId)
    if (!live || live.thread.byId[entryId]?.kind !== 'ssh_exec') return
    if (changes.phase === 'settled') {
      live.origins.delete(`ssh-exec:${entryId}`)
      live.origins.delete(`ssh-rollout:${entryId}`)
      live.lateCards.delete(entryId)
    }
    this.core.emit(live, [{ op: 'entry.update', id: entryId, changes }])
    if (changes.phase === 'settled') {
      this.parts.permissions.stopWaiting(live)
      this.parts.activity.updateBadge()
    }
    this.core.touch(live.id)
  }

  answerSshExec(
    sessionId: string,
    entryId: string,
    decision: 'run' | 'deny',
    canary?: boolean,
    canaryAlias?: string,
    device?: FromDevice,
  ): void {
    this.core.recordOf(sessionId)
    const live = this.core.live.get(sessionId)
    const entry = live?.thread.byId[entryId]
    if (!live || entry?.kind !== 'ssh_exec') {
      throw notFound(t('session.waiting.ssh.gone'))
    }
    const waitKey = this.sshWaitKey(sessionId, entryId)
    if (entry.phase !== 'pending_exec' || !this.sshExecWaits.has(waitKey)) {
      throw new HostError('not_found', t('session.waiting.ssh.answered'), {
        reason: ALREADY_ANSWERED,
        device: entry.device ?? null,
      })
    }
    if (entry.expiresAt !== null && this.core.now() >= entry.expiresAt) {
      this.settleSshExecWait(sessionId, entryId, { decision: 'expired' })
      throw new HostError('not_found', t('session.waiting.ssh.answered'), {
        reason: ALREADY_ANSWERED,
        device: entry.device ?? null,
      })
    }
    if (decision === 'deny') {
      this.settleSshExecWait(sessionId, entryId, { decision: 'deny', device })
      return
    }
    this.settleSshExecWait(sessionId, entryId, {
      decision: 'run',
      canary: canary ?? entry.defaultCanary,
      canaryAlias: canaryAlias ?? entry.canaryTargetAlias,
      device,
    })
  }

  /** Prompts Card 3: Canary result confirmation before continuing rollout. */
  sshRolloutAsked(
    sessionId: string,
    entryId: string,
    waitMs = SSH_APPROVAL_WAIT_MS,
  ): Promise<SshRolloutAnswer> {
    const live = this.core.live.get(sessionId)
    if (!live || live.thread.byId[entryId]?.kind !== 'ssh_exec') {
      return Promise.resolve({ decision: 'ended' })
    }
    live.origins.set(`ssh-rollout:${entryId}`, entryId)
    live.lateCards.delete(entryId)
    this.core.emit(live, [
      { op: 'entry.update', id: entryId, changes: { expiresAt: this.core.now() + waitMs } },
    ])
    const status = live.thread.session.status
    if (status === 'running' || status === 'ready') {
      this.core.update(live, { status: 'awaiting_permission' })
    }
    this.core.touch(live.id)
    this.parts.activity.updateBadge()
    const body = t('attention.sshCanary')
    this.deps.events.attention(live.id, 'permission', this.core.titleOf(live), body, {
      id: entryId,
    })
    const waitKey = this.sshWaitKey(sessionId, entryId)
    return new Promise<SshRolloutAnswer>((resolve) => {
      const timer = setTimeout(
        () => this.settleSshRolloutWait(sessionId, entryId, { decision: 'expired' }),
        waitMs,
      )
      this.sshRolloutWaits.set(waitKey, (given) => {
        clearTimeout(timer)
        resolve(given)
      })
    })
  }

  answerSshRollout(
    sessionId: string,
    entryId: string,
    decision: 'continue' | 'stop',
    device?: FromDevice,
  ): void {
    this.core.recordOf(sessionId)
    const live = this.core.live.get(sessionId)
    const entry = live?.thread.byId[entryId]
    if (!live || entry?.kind !== 'ssh_exec') {
      throw notFound(t('session.waiting.ssh.gone'))
    }
    const waitKey = this.sshWaitKey(sessionId, entryId)
    if (entry.phase !== 'pending_rollout' || !this.sshRolloutWaits.has(waitKey)) {
      throw new HostError('not_found', t('session.waiting.ssh.answered'), {
        reason: ALREADY_ANSWERED,
        device: entry.device ?? null,
      })
    }
    if (entry.expiresAt !== null && this.core.now() >= entry.expiresAt) {
      this.settleSshRolloutWait(sessionId, entryId, { decision: 'expired' })
      throw new HostError('not_found', t('session.waiting.ssh.answered'), {
        reason: ALREADY_ANSWERED,
        device: entry.device ?? null,
      })
    }
    this.settleSshRolloutWait(sessionId, entryId, { decision, device })
  }

  /** Records Card 4: hard security block for host key mismatch or unverified host. */
  sshAlertRecorded(sessionId: string, draft: SshAlertDraft): void {
    const live = this.core.live.get(sessionId)
    if (!live) return
    const entry: Extract<ThreadEntry, { kind: 'ssh_alert' }> = {
      kind: 'ssh_alert',
      id: this.core.nextId(live),
      ...draft,
      after: agentEntryBefore(live.thread),
    }
    this.core.emit(live, [{ op: 'entry.add', entry }])
    this.core.touch(live.id)
  }

  settleSshAccessWait(sessionId: string, entryId: string, answer: SshAccessAnswer): void {
    const waitKey = this.sshWaitKey(sessionId, entryId)
    const resolve = this.sshAccessWaits.get(waitKey)
    this.sshAccessWaits.delete(waitKey)
    const live = this.core.live.get(sessionId)
    if (live) {
      live.origins.delete(`ssh-access:${entryId}`)
      live.lateCards.delete(entryId)
      if (!resolve && (answer.decision === 'expired' || answer.decision === 'ended')) {
        const entry = live.thread.byId[entryId]
        if (entry?.kind === 'ssh_access' && entry.outcome === null) {
          this.core.emit(live, [
            { op: 'entry.update', id: entryId, changes: { outcome: { kind: answer.decision } } },
          ])
        }
      }
      this.parts.permissions.stopWaiting(live)
      this.core.touch(live.id)
      this.parts.activity.updateBadge()
    }
    resolve?.(answer)
  }

  settleSshExecWait(sessionId: string, entryId: string, answer: SshExecAnswer): void {
    const waitKey = this.sshWaitKey(sessionId, entryId)
    const resolve = this.sshExecWaits.get(waitKey)
    this.sshExecWaits.delete(waitKey)
    const live = this.core.live.get(sessionId)
    if (live) {
      live.origins.delete(`ssh-exec:${entryId}`)
      live.lateCards.delete(entryId)
      if (!resolve && (answer.decision === 'expired' || answer.decision === 'ended')) {
        const entry = live.thread.byId[entryId]
        if (
          entry?.kind === 'ssh_exec' &&
          entry.phase === 'pending_exec' &&
          entry.outcome === null
        ) {
          this.core.emit(live, [
            {
              op: 'entry.update',
              id: entryId,
              changes: { phase: 'settled', outcome: { kind: answer.decision } },
            },
          ])
        }
      }
      this.parts.permissions.stopWaiting(live)
      this.core.touch(live.id)
      this.parts.activity.updateBadge()
    }
    resolve?.(answer)
  }

  settleSshRolloutWait(sessionId: string, entryId: string, answer: SshRolloutAnswer): void {
    const waitKey = this.sshWaitKey(sessionId, entryId)
    const resolve = this.sshRolloutWaits.get(waitKey)
    this.sshRolloutWaits.delete(waitKey)
    const live = this.core.live.get(sessionId)
    if (live) {
      live.origins.delete(`ssh-rollout:${entryId}`)
      live.lateCards.delete(entryId)
      if (!resolve && (answer.decision === 'expired' || answer.decision === 'ended')) {
        const entry = live.thread.byId[entryId]
        if (
          entry?.kind === 'ssh_exec' &&
          entry.phase === 'pending_rollout' &&
          entry.outcome === null
        ) {
          this.core.emit(live, [
            {
              op: 'entry.update',
              id: entryId,
              changes: { phase: 'settled', outcome: { kind: answer.decision } },
            },
          ])
        }
      }
      this.parts.permissions.stopWaiting(live)
      this.core.touch(live.id)
      this.parts.activity.updateBadge()
    }
    resolve?.(answer)
  }

  /**
   * Ends this part's card behind `requestId` with its turn or its session; false for a card of
   * another part. Managed SSH approval cards wait their own window past a normal turn end so the
   * user can still approve or deny if the agent ended its turn without retrying a `pending` wait.
   * Closing, stopping, or detaching the session (`keepNonBlocking === false`) settles them.
   */
  endCard(live: Live, requestId: string, entryId: string, keepNonBlocking: boolean): boolean {
    if (requestId.startsWith('ssh-access:')) {
      const entry = live.thread.byId[entryId]
      const expired =
        entry?.kind === 'ssh_access' &&
        entry.expiresAt !== null &&
        this.core.now() >= entry.expiresAt
      if (
        keepNonBlocking &&
        this.sshAccessWaits.has(this.sshWaitKey(live.id, entryId)) &&
        !expired
      ) {
        live.lateCards.add(entryId)
      } else {
        this.settleSshAccessWait(live.id, entryId, { decision: expired ? 'expired' : 'ended' })
      }
      return true
    }
    if (requestId.startsWith('ssh-exec:')) {
      const entry = live.thread.byId[entryId]
      const expired =
        entry?.kind === 'ssh_exec' && entry.expiresAt !== null && this.core.now() >= entry.expiresAt
      if (keepNonBlocking && this.sshExecWaits.has(this.sshWaitKey(live.id, entryId)) && !expired) {
        live.lateCards.add(entryId)
      } else {
        this.settleSshExecWait(live.id, entryId, { decision: expired ? 'expired' : 'ended' })
      }
      return true
    }
    if (requestId.startsWith('ssh-rollout:')) {
      const entry = live.thread.byId[entryId]
      const expired =
        entry?.kind === 'ssh_exec' && entry.expiresAt !== null && this.core.now() >= entry.expiresAt
      if (
        keepNonBlocking &&
        this.sshRolloutWaits.has(this.sshWaitKey(live.id, entryId)) &&
        !expired
      ) {
        live.lateCards.add(entryId)
      } else {
        this.settleSshRolloutWait(live.id, entryId, { decision: expired ? 'expired' : 'ended' })
      }
      return true
    }
    return false
  }

  /** Answers every waiting call as ended, as the host stops. */
  shutdown(): void {
    for (const resolve of this.sshAccessWaits.values()) resolve({ decision: 'ended' })
    this.sshAccessWaits.clear()
    for (const resolve of this.sshExecWaits.values()) resolve({ decision: 'ended' })
    this.sshExecWaits.clear()
    for (const resolve of this.sshRolloutWaits.values()) resolve({ decision: 'ended' })
    this.sshRolloutWaits.clear()
  }
}
