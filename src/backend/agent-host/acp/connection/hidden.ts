// Hidden sessions: the turns Kettu runs for itself and collects the text of, and their removal from
// the agent's history.

import type { SessionUpdate } from '@agentclientprotocol/sdk/unstable'
import type { Platform } from '@shared/platform'
import type { TokenTotals } from '@shared/thread'
import type { CollectedTurn, ModelTokens, PromptBlock } from '../../connection'
import { addTokenTotals } from '../../session-updates'
import { agyDirectCli, type AgySessionCleaner, createAgySessionCleaner } from '../agy-clean'
import { addModels } from '../agy-steering'
import { hiddenPermissionRecoveryPrompt } from '../hidden-permission'
import { DELETE_AGAIN_MS, promptsHidden, type Removal } from '../hidden-sessions'
import type { AcpDeps } from './deps'
import type { AcpCore } from './core'
import type { AcpParts } from './parts'
import type { CollectOptions } from '../../connection'

export interface HiddenCollector {
  onUpdate: (update: SessionUpdate) => void
  hadDenial: boolean
  deniedTools: Set<string>
  cancelled: boolean
}

export class AcpHidden {
  /** Sessions Kettu runs a report in, which no thread shows. */
  private readonly collectors = new Map<string, HiddenCollector>()
  /** 隐藏会话（侧聊/摘要等）打开或 fork 时的工作目录，用于只读权限敏感路径判定。 */
  private readonly hiddenCwds = new Map<string, string>()
  /** Hidden sessions an agent keeps once prompted: open to read, never to prompt. */
  private readonly unprompted = new Set<string>()
  /** How its hidden sessions go, once `initialize` has answered. */
  private removal: Removal | null = null
  /** agy 打开的隐藏会话集合，用于识别发过 prompt 后需要静默清理的会话。 */
  private readonly agyHidden = new Set<string>()
  /** 已落盘（发过 prompt 或由隐藏 fork 创建）、关闭后必须执行清理的 agy 隐藏会话集合。 */
  private readonly agyDirtyHidden = new Set<string>()
  /** agy 隐藏会话的外部静默清理器（基于 `agy conversations clean --yes`）。 */
  private readonly agyCleaner: AgySessionCleaner | null = null

  constructor(
    private readonly deps: Pick<AcpDeps, 'hooks'>,
    private readonly core: AcpCore,
    private readonly parts: Pick<AcpParts, 'sessions' | 'turns' | 'updates'>,
  ) {
    if (core.agy) {
      const hooks = deps.hooks
      const platform = hooks.platform ?? (process.platform as Platform)
      const directCli = agyDirectCli(hooks.spec)
      this.agyCleaner =
        hooks.agyCleaner !== undefined
          ? hooks.agyCleaner
          : directCli
            ? createAgySessionCleaner({
                program: directCli.program,
                args: directCli.args,
                env: hooks.env,
                platform,
                ...(hooks.home ? { home: hooks.home } : {}),
              })
            : null
    }
  }

  async collect(
    sessionId: string,
    prompt: string | readonly PromptBlock[],
    options?: CollectOptions,
  ): Promise<string[]> {
    return (await this.collectWithUsage(sessionId, prompt, options)).texts
  }

  async collectWithUsage(
    sessionId: string,
    prompt: string | readonly PromptBlock[],
    options?: CollectOptions,
  ): Promise<CollectedTurn> {
    const startedAt = performance.now()
    const messages: { id: string | null; text: string }[] = []
    this.parts.updates.dropEarly(sessionId)
    const collector: HiddenCollector = {
      onUpdate: (update) => {
        if (
          update.sessionUpdate === 'agent_message_chunk' ||
          update.sessionUpdate === 'agent_thought_chunk' ||
          update.sessionUpdate === 'plan'
        ) {
          options?.onActivity?.()
        }
        if (update.sessionUpdate !== 'agent_message_chunk' || update.content.type !== 'text') return
        const id = update.messageId ?? null
        const last = messages.at(-1)
        if (last && (id === null || last.id === id)) last.text += update.content.text
        else messages.push({ id, text: update.content.text })
      },
      hadDenial: false,
      deniedTools: new Set(),
      cancelled: false,
    }
    this.collectors.set(sessionId, collector)
    let totalTokens: TokenTotals | null = null
    let totalModels: ModelTokens[] = []
    try {
      let result = await this.parts.turns.prompt(
        sessionId,
        typeof prompt === 'string' ? [{ type: 'text', text: prompt }] : prompt,
      )
      if (result.tokens) totalTokens = addTokenTotals(totalTokens, result.tokens)
      if (result.models.length > 0) totalModels = addModels(totalModels, result.models)
      // Some ACP harnesses (e.g. agy acp) abort the active turn and return an empty end_turn when
      // a hidden permission request receives reject_once. Retry once with a plain-text instruction
      // so the model can still answer without tools.
      if (
        collector.hadDenial &&
        !collector.cancelled &&
        !this.core.isClosed &&
        result.stopReason === 'end_turn' &&
        messages.every((message) => message.text.trim() === '')
      ) {
        const denied = [...collector.deniedTools]
        collector.hadDenial = false
        collector.deniedTools.clear()
        messages.length = 0
        this.deps.hooks.log(
          'info',
          `Hidden session ${sessionId} ended with no text after denying tool permission` +
            `${denied.length > 0 ? ` (${denied.join(', ')})` : ''}; retrying without tools`,
        )
        result = await this.parts.turns.prompt(sessionId, [
          { type: 'text', text: hiddenPermissionRecoveryPrompt(denied) },
        ])
        if (result.tokens) totalTokens = addTokenTotals(totalTokens, result.tokens)
        if (result.models.length > 0) totalModels = addModels(totalModels, result.models)
      }
    } finally {
      this.collectors.delete(sessionId)
      this.parts.updates.unregister(sessionId)
    }
    const durationMs = Math.max(0, Math.round(performance.now() - startedAt))
    return {
      texts: messages.map((message) => message.text),
      tokens: totalTokens,
      model: totalModels[0]?.model ?? null,
      models: totalModels,
      durationMs,
      coldStartMs: null,
    }
  }

  get hiddenSessions(): boolean {
    if (this.removal === 'close-and-clean') return this.agyCleaner !== null
    return promptsHidden(this.removal)
  }

  get unpromptedSessions(): boolean {
    return this.removal !== null
  }

  async removeHidden(sessionId: string, log: (message: string) => void): Promise<void> {
    const removal = this.removal
    const needsAgyClean = removal === 'close-and-clean' && this.agyDirtyHidden.has(sessionId)
    this.parts.updates.unregister(sessionId)
    this.unprompted.delete(sessionId)
    if (!removal) return
    const failed = (error: unknown): void => {
      if (!this.core.isClosed) log((error as Error).message)
    }
    if (needsAgyClean) {
      await this.parts.sessions.closeSession(sessionId, { waitExit: true }).catch(failed)
      if (this.agyCleaner) {
        await this.agyCleaner(sessionId).catch(failed)
      }
      return
    }
    if (removal === 'close' || removal === 'close-unprompted' || removal === 'close-and-clean') {
      await this.parts.sessions.closeSession(sessionId).catch(failed)
      return
    }
    await this.parts.sessions.deleteSession(sessionId).catch(failed)
    for (const delay of removal === 'delete-again' ? DELETE_AGAIN_MS : []) {
      setTimeout(
        () => void this.parts.sessions.deleteSession(sessionId).catch(failed),
        delay,
      ).unref()
    }
  }

  collectorOf(sessionId: string): HiddenCollector | undefined {
    return this.collectors.get(sessionId)
  }

  addCollector(sessionId: string, collector: HiddenCollector): void {
    this.collectors.set(sessionId, collector)
  }

  removeCollector(sessionId: string): void {
    this.collectors.delete(sessionId)
  }

  /** The folder hidden session `sessionId` was opened in. */
  hiddenCwdOf(sessionId: string): string | undefined {
    return this.hiddenCwds.get(sessionId)
  }

  /** Notes a hidden session just opened in `cwd`. */
  openedHidden(sessionId: string, cwd: string): void {
    this.hiddenCwds.set(sessionId, cwd)
    if (!this.hiddenSessions) this.unprompted.add(sessionId)
    if (this.core.agy) this.agyHidden.add(sessionId)
  }

  rememberCwd(sessionId: string, cwd: string): void {
    this.hiddenCwds.set(sessionId, cwd)
  }

  /** Notes a hidden agy session a fork wrote, which must be cleaned once closed. */
  forkedAgyHidden(sessionId: string): void {
    this.agyHidden.add(sessionId)
    this.agyDirtyHidden.add(sessionId)
  }

  isUnprompted(sessionId: string): boolean {
    return this.unprompted.has(sessionId)
  }

  /** Notes a prompt, after which a hidden agy session must be cleaned once closed. */
  markPrompted(sessionId: string): void {
    if (this.core.agy && this.agyHidden.has(sessionId)) {
      this.agyDirtyHidden.add(sessionId)
    }
  }

  learnRemoval(removal: Removal | null): void {
    this.removal = removal
  }

  /** Forgets a closed or deleted session. */
  forget(sessionId: string): void {
    this.hiddenCwds.delete(sessionId)
    this.unprompted.delete(sessionId)
    this.agyHidden.delete(sessionId)
    this.agyDirtyHidden.delete(sessionId)
  }
}
