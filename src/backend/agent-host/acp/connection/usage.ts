// agy's plan limits read in-process with `/usage`, on a hidden guest session or from a prompt the
// user sent.

import os from 'node:os'
import { methods } from '@agentclientprotocol/sdk/unstable'
import type { PlanLimit } from '@shared/agent-host'
import { parseAntigravityAcpUsage } from '../../vendor-usage/antigravity'
import { readSessionProcessMeta } from './commands'
import type { HiddenCollector } from './hidden'
import type { AcpDeps } from './deps'
import type { AcpCore } from './core'
import type { AcpParts } from './parts'

/** `session-router` 复用已存在活跃会话子进程创建临时 guest 会话的内部元信息键。 */
const REUSE_CHILD_META = 'sh.kettu/reuse-child'
/** Timeout for in-process `agy acp` `/usage` quota reads. */
const AGY_ACP_USAGE_TIMEOUT_MS = 15_000

export class AgyLiveUsage {
  /** Whether `agy acp` supports the non-model `/usage` command (1.5.31+ or advertised in commands). */
  private agyAcpUsageSupported = false
  /** Reusable hidden guest session for in-process `agy acp` `/usage` quota reads. */
  private agyUsageGuest: { sessionId: string; pid: number | null } | null = null
  /** In-flight deduplication promise for `readAgyLiveLimits`. */
  private agyUsageRead: Promise<PlanLimit[] | null> | null = null
  /** Captures agent reply text when the user sends `/usage` in an active agy session. */
  private readonly agyPromptUsageCapture = new Map<string, string[]>()

  constructor(
    private readonly deps: Pick<AcpDeps, 'hooks'>,
    private readonly core: AcpCore,
    private readonly parts: Pick<AcpParts, 'commands' | 'hidden' | 'turns' | 'updates'>,
  ) {}

  /**
   * Reads refreshed Antigravity plan limits in-process via `agy acp` 1.5.31+'s non-model `/usage`
   * slash command on a reusable hidden guest session hosted inside an already-running `agy acp`
   * child process (never spawning a second `agy` process or triggering `antigravity-cli#1884`).
   */
  readAgyLiveLimits(existingLimits?: readonly PlanLimit[]): Promise<PlanLimit[] | null> {
    if (!this.core.agy || this.core.isClosed || !this.agyAcpUsageSupported)
      return Promise.resolve(null)
    if (this.agyUsageRead) return this.agyUsageRead
    const run = (async (): Promise<PlanLimit[] | null> => {
      const ensureGuest = async (): Promise<string | null> => {
        if (this.agyUsageGuest) {
          const { pid, sessionId } = this.agyUsageGuest
          const alive = pid === null || this.parts.commands.hasProcess(pid)
          if (alive) return sessionId
          this.agyUsageGuest = null
        }
        try {
          const created = await this.core.call(() =>
            this.core.connection.agent.request(methods.agent.session.new, {
              cwd: this.deps.hooks.home ?? os.homedir(),
              mcpServers: [],
              _meta: { [REUSE_CHILD_META]: true },
            }),
          )
          if (this.core.isClosed || typeof created.sessionId !== 'string' || !created.sessionId) {
            return null
          }
          const proc = readSessionProcessMeta(created._meta)
          this.agyUsageGuest = { sessionId: created.sessionId, pid: proc?.pid ?? null }
          this.parts.updates.dropEarly(created.sessionId)
          return created.sessionId
        } catch {
          return null
        }
      }

      const queryGuest = async (guestId: string): Promise<string> => {
        const chunks: string[] = []
        this.parts.updates.reopen(guestId)
        this.parts.updates.dropEarly(guestId)
        const collector: HiddenCollector = {
          onUpdate: (update) => {
            if (update.sessionUpdate !== 'agent_message_chunk' || update.content.type !== 'text') {
              return
            }
            chunks.push(update.content.text)
          },
          hadDenial: false,
          deniedTools: new Set(),
          cancelled: false,
        }
        this.parts.hidden.addCollector(guestId, collector)
        let timer: ReturnType<typeof setTimeout> | null = null
        try {
          await Promise.race([
            this.parts.turns.sendPrompt(guestId, [{ type: 'text', text: '/usage' }]),
            new Promise<never>((_, reject) => {
              timer = setTimeout(() => {
                void this.parts.turns.cancel(guestId).catch(() => {})
                reject(new Error('agy acp /usage timed out'))
              }, AGY_ACP_USAGE_TIMEOUT_MS)
              timer.unref?.()
            }),
          ])
          return chunks.join('')
        } finally {
          if (timer) clearTimeout(timer)
          this.parts.hidden.removeCollector(guestId)
          this.parts.updates.dropEarly(guestId)
        }
      }

      for (let attempt = 0; attempt < 2; attempt++) {
        const hadCachedGuest = this.agyUsageGuest !== null
        const guestId = await ensureGuest()
        if (!guestId) return null
        try {
          const text = await queryGuest(guestId)
          const now = Date.now()
          const parsed = parseAntigravityAcpUsage(text, now, existingLimits)
          if (!parsed) return null
          if (parsed.usage.balances.length > 0) {
            this.deps.hooks.balances?.(parsed.usage.balances)
          }
          if (parsed.usage.limits.length === 0) {
            if (parsed.usage.balances.length > 0) return []
            return parsed.hasQuotaSection ? null : []
          }
          return parsed.usage.limits
        } catch (error) {
          this.agyUsageGuest = null
          if (hadCachedGuest && attempt === 0 && !this.core.isClosed) continue
          this.deps.hooks.log(
            'warn',
            `In-process agy acp /usage read failed: ${(error as Error).message}`,
          )
          return null
        }
      }
      return null
    })().finally(() => {
      if (this.agyUsageRead === run) this.agyUsageRead = null
    })
    this.agyUsageRead = run
    return run
  }

  /** Notes whether agy answers `/usage` over ACP. */
  learnAcpUsage(supported: boolean): void {
    this.agyAcpUsageSupported = supported
  }

  acpUsageSupported(): boolean {
    return this.agyAcpUsageSupported
  }

  /** Starts keeping the reply of a `/usage` turn of session `sessionId`. */
  startCapture(sessionId: string): void {
    this.agyPromptUsageCapture.set(sessionId, [])
  }

  stopCapture(sessionId: string): void {
    this.agyPromptUsageCapture.delete(sessionId)
  }

  /** Keeps `text` if session `sessionId` runs a `/usage` turn. */
  capture(sessionId: string, text: string): void {
    const captured = this.agyPromptUsageCapture.get(sessionId)
    if (captured) captured.push(text)
  }

  /** The reply kept of a `/usage` turn, which is no longer kept. */
  takeCapture(sessionId: string): string[] | undefined {
    const chunks = this.agyPromptUsageCapture.get(sessionId)
    this.agyPromptUsageCapture.delete(sessionId)
    return chunks
  }

  /** Forgets a session Kettu let go of, and the guest session if its process went with it. */
  forget(sessionId: string): void {
    if (this.agyUsageGuest && this.agyUsageGuest.pid !== null) {
      const stillAlive = this.parts.commands.hasProcess(this.agyUsageGuest.pid)
      if (!stillAlive) this.agyUsageGuest = null
    }
    this.agyPromptUsageCapture.delete(sessionId)
  }

  close(): void {
    this.agyUsageGuest = null
    this.agyPromptUsageCapture.clear()
  }
}
