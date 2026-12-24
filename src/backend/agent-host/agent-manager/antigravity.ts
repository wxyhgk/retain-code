// Antigravity's account: its sign-in, its plan, the reads of its limits that wait until it is idle,
// and its own sign-in window.

import type { AgentStatus, AgyFolderProbe } from '@shared/agent-host'
import { rm } from 'node:fs/promises'
import path from 'node:path'
import { ensureSharedAgyConfig } from '@shared/antigravity-config-link'
import type { AgentId } from '@shared/thread'
import { pathKey } from '../../../common/node/paths'
import { AntigravityLoginManager } from '../antigravity/antigravity-login'
import {
  AGY_ISOLATION_MIN_VERSION,
  antigravityUsageProbeHome,
  probeAntigravityFolder,
  supportsAgyIsolation,
} from '../antigravity/antigravity-token'
import { HostError, invalidParams } from '../errors'
import { t } from '../i18n'
import type { AgentManagerDeps } from './deps'
import type { Slot } from './slot'
import type { AgentCore } from './core'
import type { AgentParts } from './parts'
import { agentError } from './errors'
import { accountMoved } from './limits-owner'

export class AntigravityAccounts {
  /** 待在微任务中补刷配额的 Antigravity 目录映射，记录是否需在空闲后主动跟进刷新。 */
  readonly deferredLimitsHomes = new Map<string, { triggerFresh: boolean; becameIdle: boolean }>()
  readonly agyLogin = new AntigravityLoginManager()

  constructor(
    private readonly deps: Pick<AgentManagerDeps, 'adaptersDir' | 'diagnostics' | 'platform'>,
    private readonly core: AgentCore,
    private readonly parts: Pick<
      AgentParts,
      'detection' | 'launch' | 'options' | 'roster' | 'status' | 'usageLimits'
    >,
  ) {}

  /**
   * Removes the registry's ACP server Kettu once downloaded to read Google Antigravity's plan
   * limits, with its session's record, from Kettu's own folder.
   */
  async removeAntigravityUsageServer(): Promise<void> {
    const folder = path.join(this.deps.adaptersDir, 'antigravity')
    await rm(folder, { recursive: true, force: true }).catch((error: unknown) => {
      const message = (error as Error).message
      this.deps.diagnostics.log('warn', `could not remove ${folder}: ${message}`)
    })
  }

  /** Ends the sign-in windows and forgets the reads that waited for an idle agent, at quit. */
  shutdown(): void {
    this.agyLogin.dispose()
    this.deferredLimitsHomes.clear()
    for (const slot of this.core.slots.values())
      this.parts.usageLimits.clearAntigravityLimitsDeferred(slot)
  }

  flushPendingAntigravityOptions(slot: Slot): void {
    if (this.core.stopped || slot.def.id !== 'antigravity') return
    const targetHome = pathKey(
      this.parts.usageLimits.antigravityHome(slot).home,
      this.deps.platform,
    )
    for (const candidate of this.core.slots.values()) {
      if (candidate.def.id !== 'antigravity' || !candidate.agyOptionsRefreshPending) continue
      if (
        pathKey(this.parts.usageLimits.antigravityHome(candidate).home, this.deps.platform) !==
        targetHome
      )
        continue
      if (this.parts.usageLimits.antigravityBusy(candidate)) continue
      candidate.agyOptionsRefreshPending = false
      this.parts.options.scheduleOptionsRefresh(candidate)
    }
  }

  /** Starts an in-app `agy acp --login` flow for an Antigravity agent and returns its Google OAuth URL. */
  async startAntigravityLogin(agentId: AgentId): Promise<{ url: string }> {
    const slot = this.core.registeredSlot(agentId)
    if (slot.def.id !== 'antigravity') {
      throw invalidParams(t('agent.agyOnly', { agent: slot.name }))
    }
    await this.parts.detection.detectAll()
    await slot.h.binaryVersionAsked
    const detection = slot.h.detection
    if (!detection || detection.state !== 'available') {
      throw new HostError(
        'agent_unavailable',
        detection?.detail ?? t('agent.notInstalled', { agent: slot.name }),
      )
    }
    const ownHome = this.core.ownHome(slot)
    const version = this.parts.launch.programVersion(slot.h, detection.spec)
    if (ownHome && version && !supportsAgyIsolation(version)) {
      throw new HostError(
        'agent_unavailable',
        t('agent.agyIsolationTooOld', {
          version,
          minVersion: AGY_ISOLATION_MIN_VERSION,
        }),
      )
    }
    if (ownHome && slot.added?.sharedConfig) {
      await ensureSharedAgyConfig(ownHome, { platform: this.deps.platform })
    }
    const p = this.deps.platform === 'win32' ? path.win32 : path.posix
    const program = this.parts.roster.binaryProgram(slot)
    const geminiDir = ownHome ? p.join(ownHome, '.gemini') : null
    return await this.agyLogin.start({
      agentId,
      program,
      geminiDir,
      env: this.parts.launch.startEnv(slot),
      platform: this.deps.platform,
    })
  }

  /** Completes an in-app `agy acp --login` flow by delivering the authorization code or callback URL. */
  async finishAntigravityLogin(agentId: AgentId, code: string): Promise<{ email: string | null }> {
    const slot = this.core.registeredSlot(agentId)
    if (slot.def.id !== 'antigravity') {
      throw invalidParams(t('agent.agyOnly', { agent: slot.name }))
    }
    const ownHome = this.core.ownHome(slot)
    const prevClearedKey = slot.agyClearedIdentityKey
    if (!ownHome && !slot.agyClearedIdentityKey) {
      slot.agyClearedIdentityKey = await this.parts.usageLimits.captureAgyIdentityKey(slot)
    }
    try {
      await this.agyLogin.finish(agentId, code)
    } catch (error) {
      slot.agyClearedIdentityKey = prevClearedKey
      throw error
    }
    if (ownHome) {
      const p = this.deps.platform === 'win32' ? path.win32 : path.posix
      await rm(p.join(ownHome, '.gemini', 'antigravity-cli', 'cache', 'acp-auth-state.json'), {
        force: true,
      }).catch(() => {})
    }
    await this.parts.usageLimits.releaseAfterAntigravitySwitch(slot)
    // The usage reads' own folder may still name the account before in its logs.
    await this.parts.usageLimits.cancelAntigravityUsage(slot)
    const { home } = this.parts.usageLimits.antigravityHome(slot)
    const probeHome = antigravityUsageProbeHome(home, this.deps.platform)
    await rm(probeHome, { recursive: true, force: true }).catch(() => {})
    this.resetAntigravityAccountCache(slot, 'signed-in')
    await this.parts.usageLimits.syncAntigravityIdentity(slot)
    if (slot.agyPlanNeedsRefresh || !slot.account?.label || !slot.account?.email) {
      await this.parts.usageLimits.probeAntigravityPlan(slot, { allowShrink: true })
    }
    this.parts.usageLimits.acceptSharedAccount(slot)
    this.parts.status.emit(slot)
    this.core.hooks.signedIn(agentId)
    if (this.parts.usageLimits.hasLimits(agentId)) {
      this.parts.usageLimits
        .refreshLimits(agentId, { force: true, probePlan: false })
        .catch((error: unknown) => {
          this.deps.diagnostics.log(
            'warn',
            `${slot.name}: the plan limits read failed: ${agentError(error).message}`,
          )
        })
    }
    return { email: slot.account?.email ?? slot.agyEmail }
  }

  /** Clears cached Antigravity account/plan/limits fields before re-reading fresh sign-in state. */
  private resetAntigravityAccountCache(slot: Slot, signIn?: AgentStatus['signIn']): void {
    slot.accountRefused = false
    slot.credentialExpired = false
    if (signIn !== undefined) slot.signIn = signIn
    slot.agyStateEpoch++
    slot.agyUsesFileStorage = false
    slot.account = null
    slot.agyEmail = null
    slot.answeredSignIn = null
    slot.signInAnswered = false
    slot.agyPlanNeedsRefresh = true
    slot.agyOptionsAllowShrink = false
    slot.agyStaleCatalogProbedSignature = null
    accountMoved(slot)
    this.parts.usageLimits.clearAntigravityLimitsDeferred(slot)
    this.parts.usageLimits.resetLimitsBackoff(slot)
  }

  /** Cancels an active in-app `agy acp --login` process for `agentId`. */
  cancelAntigravityLogin(agentId: AgentId): void {
    this.agyLogin.cancel(agentId)
  }

  /** Probes an existing folder for Antigravity OAuth tokens, config and sessions. */
  async probeAntigravityFolder(folder: string): Promise<AgyFolderProbe> {
    return await probeAntigravityFolder(folder, this.deps.platform)
  }
}
