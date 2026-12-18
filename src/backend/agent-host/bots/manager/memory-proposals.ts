// Memories a Bot proposed outside a session, kept until the user answers them.

import type { BotMemoryProposal } from '@shared/bots'
import { HostError, notFound } from '../../errors'
import { t } from '../../i18n'
import type { BotCore } from './core'
import type { BotManagerDeps } from './deps'
import type { BotParts } from './parts'
import { WatchedMap } from './watched'
import type { BotRuntimeState } from '../storage'
import { byKey } from './helpers'

export class BotMemoryProposals {
  /** Bot memories outside sessions proposed, per Bot, until the user answers them. */
  private readonly memoryProposals = new WatchedMap<string, BotMemoryProposal[]>(() =>
    this.parts.runtime.saveRuntimeSoon(),
  )

  constructor(
    private readonly deps: Pick<BotManagerDeps, 'emit' | 'sessions'>,
    private readonly core: BotCore,
    private readonly parts: Pick<BotParts, 'chats' | 'lifecycle' | 'runtime'>,
  ) {}

  /** Records a Bot memory an outside session proposed, for the Bot's panel to list. */
  noteMemoryProposal(
    sessionId: string,
    entryId: string,
    proposal: { title: string; description: string },
  ): void {
    if (!this.core.loaded || this.core.disposed) return
    const botId =
      this.deps.sessions.botRefOf?.(sessionId)?.botId ?? this.parts.chats.botIdOfChat(sessionId)
    if (!botId || !this.core.bots.has(botId)) return
    const list = this.memoryProposals.get(botId) ?? []
    if (list.some((item) => item.sessionId === sessionId && item.entryId === entryId)) return
    this.memoryProposals.set(botId, [
      ...list,
      {
        sessionId,
        entryId,
        title: proposal.title,
        description: proposal.description,
        createdAt: this.core.now(),
      },
    ])
    this.emitMemoryProposals(botId)
  }

  /** Forgets a proposal once it was answered, wherever that happened. */
  dropMemoryProposal(sessionId: string, entryId: string): void {
    for (const [botId, list] of [...this.memoryProposals.entries()]) {
      const kept = list.filter((item) => item.sessionId !== sessionId || item.entryId !== entryId)
      if (kept.length === list.length) continue
      if (kept.length > 0) this.memoryProposals.set(botId, kept)
      else this.memoryProposals.delete(botId)
      this.emitMemoryProposals(botId)
    }
  }

  /**
   * Answers a proposal listed for `botId` with `answer`, which writes or declines it in its
   * session, then forgets it; one its session no longer holds is forgotten too.
   */
  async answerMemoryProposal(
    botId: string,
    sessionId: string,
    entryId: string,
    answer: () => Promise<void>,
  ): Promise<void> {
    await this.parts.lifecycle.load()
    const listed = this.memoryProposals.get(botId) ?? []
    if (!listed.some((item) => item.sessionId === sessionId && item.entryId === entryId)) {
      throw notFound(t('session.waiting.memoryProposal.gone'))
    }
    try {
      await answer()
    } catch (error) {
      if (error instanceof HostError && error.code === 'not_found') {
        this.dropMemoryProposal(sessionId, entryId)
      }
      throw error
    }
    this.dropMemoryProposal(sessionId, entryId)
  }

  /** The Bot memories waiting for the user's answer, oldest first. */
  async listMemoryProposals(botId: string): Promise<BotMemoryProposal[]> {
    await this.parts.lifecycle.load()
    if (!this.core.bots.has(botId)) throw notFound(`Bot ${botId} not found`)
    return [...(this.memoryProposals.get(botId) ?? [])]
  }

  private emitMemoryProposals(botId: string): void {
    this.deps.emit({
      type: 'bot.memoryProposals',
      botId,
      proposals: [...(this.memoryProposals.get(botId) ?? [])],
    })
  }

  /** Takes back the proposals the runtime file kept. */
  restoreRuntime(runtime: BotRuntimeState): void {
    this.memoryProposals.clear()
    for (const [botId, proposals] of Object.entries(runtime.memoryProposals)) {
      if (this.core.bots.has(botId) && proposals.length > 0)
        this.memoryProposals.set(botId, proposals)
    }
  }

  /** The proposals the runtime file keeps. */
  runtimeState(): Pick<BotRuntimeState, 'memoryProposals'> {
    return { memoryProposals: byKey(this.memoryProposals, (items) => [...items]) }
  }

  forgetBot(botId: string): void {
    this.memoryProposals.delete(botId)
  }
}
