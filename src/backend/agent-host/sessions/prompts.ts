// A message on its way to the agent: its commands, attachments, origin and entry in the thread. The
// renderer names each attachment by its record's id; the host fills in the rest from the record,
// and at send time builds what goes to the agent from what it advertised.

import type { AttachmentBytes } from '@shared/agent-host'
import { PROMPT_BYTES, promptShare } from '@shared/attachments'
import { BOT_SPACE_ADD_MAX_BYTES } from '@shared/bots'
import { classifyProtectedPath } from '@shared/file-access'
import { mentionedSkills } from '@shared/slash'
import type {
  AgentId,
  Attachment,
  CommandRun,
  FromChannel,
  FromDevice,
  FromSession,
  Patch,
  SlashCommand,
  ThreadEntry,
  UserContent,
  InterSessionKind,
  QueuedPrompt,
} from '@shared/thread'
import { fileURLToPath } from 'node:url'
import { agentEntryBefore } from '../artifacts/entries'
import {
  blockBytes,
  embedFile,
  linkBlock,
  pastedTextBlock,
  resolvePath,
  sendAttachment,
  toArrayBuffer,
  type AttachmentRecord,
  type Attachments,
} from '../files/attachments'
import type { CommandNeeds } from '../commands/format'
import { promptBlocks, skillNotice, type PromptBlock } from '../connection'
import { HostError, invalidParams, notFound } from '../errors'
import { listOf, t } from '../i18n'
import type { SessionRecord } from '../storage'
import type { StoredBlob } from '../threads/model'
import { originOf, originText, type StoredOrigin } from '../threads/origins'
import type { SessionManagerDeps } from './deps'
import type { Live } from './live'
import type { SessionCore } from './core'
import type { SessionParts } from './parts'
import { canSend } from './agent-tasks'
import { busyError } from './notices'
import { agentGone } from '../agent-manager/errors'
import { entryHolds } from './thread-activity'

export class SessionPrompts {
  constructor(
    private readonly deps: Pick<
      SessionManagerDeps,
      | 'agents'
      | 'attachments'
      | 'botChatFileSent'
      | 'commands'
      | 'diagnostics'
      | 'fileAccess'
      | 'onUserPrompt'
      | 'options'
      | 'platform'
      | 'threads'
      | 'toolSkills'
    >,
    private readonly core: SessionCore,
    private readonly parts: Pick<
      SessionParts,
      | 'botSessions'
      | 'checkpoints'
      | 'connection'
      | 'decisionsUnit'
      | 'interSession'
      | 'limits'
      | 'outsideTurns'
      | 'queue'
      | 'recovery'
      | 'refresh'
      | 'release'
      | 'reports'
      | 'runningTurns'
      | 'subagents'
      | 'switching'
      | 'titles'
      | 'turns'
      | 'worktrees'
    >,
  ) {}

  assertRegistered(sessionId: string): void {
    const { agentId } = this.core.recordOf(sessionId)
    if (!this.deps.agents.has(agentId)) throw agentGone(agentId)
    this.deps.agents.assertEnabled(agentId)
  }

  /** Sends a prompt; a session that is not attached attaches to its agent as the turn starts. */
  async prompt(
    sessionId: string,
    content: UserContent[],
    portId?: string,
    device?: FromDevice,
    language?: string,
  ): Promise<void> {
    this.parts.worktrees.refuseWhileHeld()
    this.parts.limits.assertRegisteredOrPreSendRescuable(sessionId)
    await this.parts.subagents.assertSubagentCanPrompt(sessionId)
    this.parts.worktrees.refuseIfCannotSend(sessionId, { allowRecoverGoneWorktree: true })
    this.parts.reports.resumeReports(sessionId)
    this.parts.limits.clearRelayChain(sessionId)
    const revived = await this.parts.release.reviveForSend(sessionId)
    if (
      revived.record.origin === 'subagent' &&
      !this.parts.subagents.isLiveDirectPromptableSwarmWorker(sessionId)
    ) {
      throw new HostError('restricted', t('session.subagent.noPrompt'))
    }
    let heldLive: Live | null = revived
    heldLive.promptSubmitHolds += 1
    const releaseSubmitHold = (): void => {
      if (!heldLive) return
      const target = heldLive
      heldLive = null
      if (target.promptSubmitHolds > 0) target.promptSubmitHolds -= 1
      if (this.core.live.get(target.id) === target) this.parts.release.refreshRelease(target)
    }
    try {
      this.parts.switching.refuseIfClosing(sessionId)
      if (this.parts.refresh.restartHoldsTurns(revived)) {
        await this.parts.queue.queue(sessionId, content, portId, device, undefined, { language })
        return
      }
      if (this.parts.switching.hasActiveTransition(revived)) {
        throw busyError(revived.thread.session.status)
      }
      if (
        canSend(revived.thread.session.status) ||
        revived.thread.session.status === 'auth_required' ||
        revived.thread.session.status === 'failed'
      ) {
        await this.parts.limits.tryPreSendAutoSwitch(revived)
      }
      if (!this.parts.switching.isLiveCurrent(sessionId, revived)) {
        throw busyError(revived.thread.session.status)
      }
      this.deps.agents.assertEnabled(revived.record.agentId)
      const prepared = await this.withCommand(revived, this.hydrate(content))
      let live = prepared.live
      if (live !== heldLive) {
        releaseSubmitHold()
        heldLive = live
        heldLive.promptSubmitHolds += 1
      }
      if (this.parts.release.isLeaving(live)) {
        releaseSubmitHold()
        live = await this.parts.release.revive(sessionId)
        heldLive = live
        heldLive.promptSubmitHolds += 1
      }
      if (
        this.parts.refresh.restartHoldsTurns(live) ||
        this.parts.outsideTurns.waitsForHelpers(live, {})
      ) {
        await this.parts.queue.queue(sessionId, content, portId, device, undefined, { language })
        return
      }
      if (
        !canSend(live.thread.session.status) ||
        this.parts.worktrees.waitsForWorktree(live) ||
        this.parts.switching.hasActiveTransition(live) ||
        this.parts.switching.teardownOver(sessionId) !== null
      ) {
        throw busyError(
          live.thread.session.status,
          live.thread.session.status === 'failed' ? live.thread.session.error?.message : null,
        )
      }
      this.sendPrompt(
        live,
        prepared.content,
        undefined,
        portId,
        device,
        undefined,
        undefined,
        undefined,
        language,
      )
    } finally {
      releaseSubmitHold()
    }
  }

  /**
   * A text that starts with one of Kettu's commands, as the message it expands to, with what it
   * names that the agent is not handed anyway in `fresh`; any other content as it is. Throws when
   * the command cannot go. `own` is what the agent calls its own commands, whose names it takes
   * as typed; `record` holds what an earlier command added, so it is not added twice.
   */
  async commandContent(
    agentId: AgentId,
    record: Pick<SessionRecord, 'commandTools'> | null,
    own: readonly SlashCommand[],
    content: UserContent[],
  ): Promise<{ content: UserContent[]; fresh: CommandNeeds | null; run: CommandRun | null }> {
    const first = content[0]
    const commands = this.deps.commands
    if (!commands || first?.type !== 'text' || !first.text.startsWith('/')) {
      return { content, fresh: null, run: null }
    }
    const found = await commands.expand(
      first.text,
      new Set(own.filter((command) => !command.source).map((command) => command.name)),
    )
    if (!found) return { content, fresh: null, run: null }
    const extra = commands.extra(agentId, found.needs)
    const kept = record?.commandTools
    const fresh = {
      skills: extra.skills.filter((name) => !kept?.skills.includes(name)),
      mcp: extra.mcp.filter((name) => !kept?.mcp.includes(name)),
    }
    return {
      content: [{ ...first, command: found.run }, ...content.slice(1)],
      fresh: fresh.skills.length + fresh.mcp.length > 0 ? fresh : null,
      run: found.run,
    }
  }

  /**
   * `content` with its leading command expanded, and the session given the skills and MCP servers
   * the command names: an attached one lets its agent go and attaches it again, which only an idle
   * session can.
   */
  async withCommand(
    live: Live,
    content: UserContent[],
  ): Promise<{ live: Live; content: UserContent[] }> {
    const found = await this.commandContent(
      live.record.agentId,
      live.record,
      live.thread.session.commands,
      content,
    )
    if (!found.fresh || !found.run) return { live, content: found.content }
    const attached = !!live.connection
    if (
      attached &&
      (this.parts.release.holdReason(live, { ignorePromptSubmitHold: true }) !== null ||
        !live.saved)
    ) {
      throw new HostError('busy', t('commands.addsBusy', { command: found.run.name }))
    }
    const kept = live.record.commandTools
    live.record.commandTools = {
      skills: [...(kept?.skills ?? []), ...found.fresh.skills],
      mcp: [...(kept?.mcp ?? []), ...found.fresh.mcp],
    }
    this.core.saveRecord(live.id)
    const target = attached
      ? await this.parts.connection.attachAgain(live, 'a command added tools')
      : live
    this.noteCommandTools(target, found.run.name, found.fresh)
    return { live: target, content: found.content }
  }

  /** The thread says which skills and MCP servers a command added to the session. */
  noteCommandTools(live: Live, command: string, added: CommandNeeds): void {
    const items = [
      ...added.skills.map((name) => t('commands.added.skill', { name })),
      ...added.mcp.map((name) => t('commands.added.mcp', { name })),
    ]
    this.core.emit(live, [
      {
        op: 'entry.add',
        entry: {
          kind: 'notice',
          id: this.core.nextId(live),
          severity: 'info',
          title: t('commands.added.title', { command }),
          description: listOf(items),
          after: agentEntryBefore(live.thread),
        },
      },
    ])
  }

  /** A new session's first turn is a user turn when it is the user's own message, as a send is. */
  markFirstTurn(live: Live, first: { user: boolean; from?: FromSession; kettu?: true }): void {
    const { user, from, kettu } = first
    live.userTurn = user
    live.channelTurn = false
    this.parts.botSessions.noteTurnOrigin(live, [{ from, kettu, own: user }])
    if (user) this.deps.onUserPrompt?.(live.id)
  }

  startFirst(live: Live, first: NonNullable<Live['first']>): void {
    if (live.startSignal?.aborted) return
    this.markFirstTurn(live, { ...first, user: first.user === true })
    this.parts.turns.startTurn(live, first.content, this.core.now(), first.entryId, first.portId)
  }

  /** Sends a prompt; `kettu` when Kettu sends it itself, as a step's reminder. */
  sendPrompt(
    live: Live,
    content: UserContent[],
    from?: FromSession,
    portId?: string,
    device?: FromDevice,
    approval?: true,
    kettu?: true,
    interSession?: InterSessionKind,
    language?: string,
    channel?: FromChannel,
    recoverGoneWorktree?: boolean,
  ): void {
    // Preserve intentional handoff-owned sends (e.g. `switchAgent()`), while blocking all other
    // active history, branch, rewind, undo, or teardown transitions.
    if (
      !this.parts.switching.isLiveCurrent(live.id, live) ||
      this.parts.switching.hasActiveTransition(live, { ignoreHandoff: true }) ||
      this.parts.switching.isTeardownPending(live.id)
    ) {
      throw busyError(live.thread.session.status)
    }
    if (this.sendUnsent(live, from, portId)) return
    content = this.parts.runningTurns.resumeWith(live, content, from)
    live.used = true
    live.userTurn =
      kettu !== true && from === undefined && approval !== true && interSession === undefined
    live.channelTurn = channel !== undefined
    this.parts.botSessions.noteTurnOrigin(live, [
      { from, channel, approval, kettu, own: live.userTurn },
    ])
    if (live.userTurn && live.record.origin === 'routine' && live.routineTurnEnded) {
      live.routineUserTakenOver = true
    }
    if (live.userTurn) {
      this.deps.onUserPrompt?.(live.id)
      if (live.record.provider === undefined) {
        this.deps.options?.used(live.record.agentId, live.thread.session.config)
      }
    }
    const now = this.core.now()
    const entryId = this.addPrompt(
      live,
      content,
      now,
      from,
      device,
      approval,
      kettu,
      language,
      channel,
      { deferTouch: true },
    )
    if (live.userTurn)
      this.parts.decisionsUnit.settleWaitingDecisionsForPrompt(live, true, { notify: false })
    this.parts.turns.startTurn(
      live,
      content,
      now,
      entryId,
      portId,
      interSession ?? false,
      recoverGoneWorktree,
    )
    // 用户在空闲态亲自发送文字消息回复时，同步结案此前遗留的非阻塞异步提问卡，避免持续阻塞工作流 report_step（#4270）。
    if (live.userTurn) this.parts.queue.skipQuestions(live, true)
  }

  /** Sends the message the end of the app kept from the agent, in place of asking it to go on. */
  private sendUnsent(live: Live, from?: FromSession, portId?: string): boolean {
    if (from?.event?.kind !== 'resumed') return false
    if (
      live.pendingInterSession[0]?.unsentEntry &&
      this.parts.interSession.drainInterSessionSync(live)
    )
      return true
    const item = this.parts.runningTurns.unsentOf(live, from)
    if (!item) return false
    this.unlist(live, item)
    this.sendQueued(live, item, portId)
    return true
  }

  unlist(live: Live, item: QueuedPrompt): void {
    const queue = live.thread.session.queue.filter((other) => other !== item)
    this.core.update(live, { queue, ...(queue.length === 0 ? { queuePaused: false } : {}) })
  }

  sendQueued(live: Live, item: QueuedPrompt, portId?: string, language?: string): void {
    const { content, from, device, approval, kettu, interSessionKind, channel } = item
    this.sendPrompt(
      live,
      content,
      from,
      portId,
      device,
      approval,
      kettu,
      interSessionKind,
      language,
      channel,
    )
    if (live.turn) live.turn.took = [item.id]
    this.parts.recovery.syncRunningSnapshot()
  }

  /**
   * Keeps who sent a message that is not the user's own from this computer, in the thread store
   * beside the thread, since the agent's history never says and a rebuild would lose it.
   */
  keepOrigin(live: Live, entry: ThreadEntry): void {
    const origin = originOf(entry)
    const store = this.deps.threads
    if (!origin || !store || entry.kind !== 'user') return
    store
      .putOrigin(live.id, { text: originText(entry.content), origin })
      .catch((error: unknown) => {
        this.deps.diagnostics.log(
          'warn',
          `Could not keep who sent a message of session ${live.id}: ${(error as Error).message}`,
        )
      })
  }

  /** The origins kept for a session's messages, for a thread about to be rebuilt; none on failure. */
  async keptOrigins(sessionId: string): Promise<StoredOrigin[]> {
    try {
      return (await this.deps.threads?.origins(sessionId)) ?? []
    } catch (error) {
      this.deps.diagnostics.log(
        'warn',
        `Could not read who sent the messages of session ${sessionId}: ${(error as Error).message}`,
      )
      return []
    }
  }

  /** The user entry of a prompt, and the title it gives a session that has none; its entry id. */
  addPrompt(
    live: Live,
    content: UserContent[],
    now: number,
    from?: FromSession,
    device?: FromDevice,
    approval?: true,
    kettu?: true,
    language?: string,
    channel?: FromChannel,
    options?: { deferTouch?: boolean },
  ): string {
    const isRealUserPrompt =
      kettu !== true && from === undefined && approval !== true && channel === undefined
    const hadRealUserMessage =
      this.parts.checkpoints.leftOut(live) > 0 ||
      live.thread.order.some((id) => {
        const existing = live.thread.byId[id]
        return (
          existing?.kind === 'user' &&
          !existing.kettu &&
          !existing.from &&
          !existing.approval &&
          !existing.channel
        )
      })
    // An agent's own commands may change its permissions in ways Kettu does not see.
    if (
      isRealUserPrompt &&
      content.some((part) => part.type === 'text' && part.text.trimStart().startsWith('/'))
    ) {
      this.parts.botSessions.noteOwnerWidened(live)
    }
    const entryId = this.core.nextId(live)
    const entry: ThreadEntry = {
      kind: 'user',
      id: entryId,
      content,
      at: now,
      ...(from ? { from } : {}),
      ...(device ? { device } : {}),
      ...(approval ? { approval } : {}),
      ...(kettu ? { kettu } : {}),
      ...(channel ? { channel } : {}),
    }
    this.core.emit(live, [{ op: 'entry.add', entry }], options)
    if (from?.channelMessage) live.record.channelMessage = from.channelMessage
    this.keepOrigin(live, entry)
    this.parts.titles.prompted(live, content, language, isRealUserPrompt && !hadRealUserMessage, {
      kettu,
      approval,
    })
    return entryId
  }

  // Attachments: the renderer names each by its record's id; the host fills in the rest from the
  // record, and at send time builds what goes to the agent from what it advertised.

  /** The content with each attachment as its record shows it; refuses one no longer held. */
  hydrate(content: UserContent[]): UserContent[] {
    let bytes = 0
    const out = content.map((item): UserContent => {
      if (item.type === 'text') bytes += Buffer.byteLength(item.text, 'utf8')
      if (item.type !== 'ref' || item.ref.kind !== 'attachment') return item
      const store = this.deps.attachments
      // Sent before: the thread keeps what it was, and its record is gone.
      if (item.ref.attachment.sent) {
        bytes += promptShare(item.ref.attachment)
        return item
      }
      if (!store) throw invalidParams(t('session.noAttachments'))
      const attachment = store.view(item.ref.attachment.id)
      bytes += promptShare(attachment)
      return { type: 'ref', ref: { kind: 'attachment', attachment } }
    })
    if (bytes > PROMPT_BYTES) throw invalidParams(t('session.promptTooLarge'))
    return out
  }

  /** A file sent in a Bot's chat goes into the Bot's space too; it never holds the message up. */
  private async keepInBotSpace(
    sessionId: string,
    store: Attachments,
    record: AttachmentRecord,
  ): Promise<void> {
    const keep = this.deps.botChatFileSent
    if (!keep || record.type === 'folder' || record.type === 'text') return
    if (record.size !== null && record.size > BOT_SPACE_ADD_MAX_BYTES) return
    try {
      const data = await store.bytes(record)
      if (data.byteLength <= BOT_SPACE_ADD_MAX_BYTES) {
        keep(sessionId, record.name, data, record.mimeType)
      }
    } catch {
      // The message still goes; the space just misses this file.
    }
  }

  /**
   * What goes to the agent for this content, how the thread shows it once sent, and the bytes
   * the thread store keeps for it. Each attachment goes as the agent's prompt capabilities allow.
   */
  async resolveAttachments(
    live: Live,
    content: readonly UserContent[],
  ): Promise<{
    wire: PromptBlock[]
    shown: UserContent[]
    /** The content with the bytes of the images the thread store keeps, for a composer. */
    written: UserContent[]
    blobs: StoredBlob[]
    ids: string[]
  }> {
    const store = this.deps.attachments
    const prompt = this.deps.agents.status(live.record.agentId).capabilities.prompt
    const wire: PromptBlock[] = []
    const shown: UserContent[] = []
    const written: UserContent[] = []
    const blobs: StoredBlob[] = []
    const ids: string[] = []
    // A pasted text sent as text follows the message's text after a blank line.
    const attach = (block: PromptBlock) => {
      const last = wire.at(-1)
      if (block.type === 'text' && last?.type === 'text') {
        wire[wire.length - 1] = { ...last, text: `${last.text}\n\n${block.text}` }
      } else {
        wire.push(block)
      }
    }
    for (const item of content) {
      if (item.type === 'ref' && item.ref.kind === 'image' && 'blob' in item.ref) {
        // An image the thread store keeps, as a message of a session that came back from it.
        const { blob, mimeType } = item.ref
        const stored = await this.storedBlob(live.id, blob).catch(() => null)
        if (!stored) throw notFound(t('session.attachmentGone', { name: mimeType }))
        const data = Buffer.from(stored.data).toString('base64')
        wire.push({ type: 'image', mimeType: stored.mime, data })
        shown.push(item)
        written.push({ type: 'ref', ref: { kind: 'image', mimeType, data } })
        continue
      }
      written.push(item)
      if (item.type !== 'ref' || item.ref.kind !== 'attachment') {
        wire.push(...promptBlocks([item]))
        shown.push(item)
        continue
      }
      if (item.ref.attachment.sent) {
        // Sent before, as when the agent asked to sign in: again from what the thread keeps.
        attach(await this.resend(live, item.ref.attachment))
        shown.push(item)
        continue
      }
      if (!store) throw invalidParams(t('session.noAttachments'))
      const record = store.get(item.ref.attachment.id)
      if (live.record.bot?.role === 'main') await this.keepInBotSpace(live.id, store, record)
      const fileAccess = this.deps.fileAccess
      const usedPromptBytes = wire.reduce((sum, block) => sum + blockBytes(block), 0)
      const sent = await sendAttachment(store, record, prompt, {
        sessionId: live.id,
        remainingPromptBytes: Math.max(0, PROMPT_BYTES - usedPromptBytes),
        ...(this.deps.platform === 'darwin' && fileAccess?.isDesktopApp
          ? {
              copyProtectedPath: async (realPath: string, sentDir: string) => {
                if (!classifyProtectedPath(realPath, fileAccess.homeDir)) return null
                const status = await fileAccess
                  .probeFullDiskAccess()
                  .catch(() => 'unknown' as const)
                if (status === 'granted') return null
                return fileAccess.copyProtectedPath(realPath, sentDir)
              },
            }
          : {}),
      })
      ids.push(record.id)
      if (sent.blob) blobs.push(sent.blob)
      attach(sent.block)
      shown.push({
        type: 'ref',
        ref: { kind: 'attachment', attachment: { ...store.view(record.id), ...sent.changes } },
      })
    }
    const toolSkills = this.deps.toolSkills?.(live.record)
    if (toolSkills && toolSkills.length > 0) {
      const promptText = content
        .filter((item): item is Extract<UserContent, { type: 'text' }> => item.type === 'text')
        .map((item) => item.command?.sent ?? item.text)
        .join('\n')
      const matched = mentionedSkills(
        promptText,
        toolSkills.map((skill) => skill.name),
      )
      if (matched.length > 0) wire.push({ type: 'text', text: skillNotice(matched) })
    }
    // A text file is read again as it goes, so it may have grown since the prompt was counted.
    if (wire.reduce((sum, block) => sum + blockBytes(block), 0) > PROMPT_BYTES) {
      throw invalidParams(t('session.promptTooLarge'))
    }
    return { wire, shown, written, blobs, ids }
  }

  private async resend(live: Live, attachment: Attachment): Promise<PromptBlock> {
    const { uri, name, mimeType, size } = attachment
    // 此前以文件链接发送的附件（含超大文本）重发时保持链接形式，避免重新内联导致超限。
    if (attachment.sent === 'linked' && uri) return linkBlock(uri, name, mimeType, size)
    if (attachment.type === 'text') {
      const stored = attachment.blob
        ? await this.storedBlob(live.id, attachment.blob).catch(() => null)
        : null
      if (!stored) throw notFound(t('session.attachmentGone', { name }))
      const text = Buffer.from(stored.data).toString('utf8')
      return pastedTextBlock(text, attachment.sent === 'embedded' ? uri : null, stored.mime)
    }
    if (attachment.sent === 'embedded' && uri) {
      const prompt = this.deps.agents.status(live.record.agentId).capabilities.prompt
      const resolved = await resolvePath(fileURLToPath(uri), 'file', name)
      return (await embedFile(resolved.real, uri, name, mimeType, prompt, resolved.size)).block
    }
    const hash = attachment.blob
    const stored = hash ? await this.storedBlob(live.id, hash).catch(() => null) : null
    if (attachment.sent === 'image' && stored) {
      const data = Buffer.from(stored.data).toString('base64')
      return { type: 'image', mimeType: stored.mime, data, ...(uri ? { uri } : {}) }
    }
    throw notFound(t('session.attachmentGone', { name }))
  }

  /** Keeps the sent bytes for the thread store. */
  commitAttachments(
    live: Live,
    resolved: { shown: UserContent[]; blobs: StoredBlob[]; ids: string[] },
  ): void {
    if (resolved.ids.length === 0) return
    for (const blob of resolved.blobs) live.blobs.set(blob.hash, blob)
    this.showSent(live, resolved.shown)
    this.parts.checkpoints.scheduleCheckpoint(live)
  }

  /**
   * A message held back unsent, as when the session's mode was lost, still names the records
   * its sent copy used; once they go it opens what was sent instead.
   */
  private showSent(live: Live, shown: readonly UserContent[]): void {
    const sent = new Map<string, Attachment>()
    for (const item of shown) {
      if (item.type === 'ref' && item.ref.kind === 'attachment' && item.ref.attachment.sent) {
        sent.set(item.ref.attachment.id, item.ref.attachment)
      }
    }
    const patches: Patch[] = []
    for (const id of live.thread.order) {
      const entry = live.thread.byId[id]
      if (entry?.kind !== 'user') continue
      let changed = false
      const content = entry.content.map((item): UserContent => {
        if (item.type !== 'ref' || item.ref.kind !== 'attachment') return item
        const attachment = item.ref.attachment.sent ? undefined : sent.get(item.ref.attachment.id)
        if (!attachment) return item
        changed = true
        return { type: 'ref', ref: { kind: 'attachment', attachment } }
      })
      if (changed) patches.push({ op: 'entry.update', id, changes: { content } })
    }
    if (patches.length > 0) this.core.emit(live, patches)
  }

  async blob(sessionId: string, hash: string): Promise<AttachmentBytes> {
    this.core.recordOf(sessionId)
    const stored = await this.storedBlob(sessionId, hash)
    if (!stored) throw notFound(t('session.noAttachment'))
    return { mimeType: stored.mime, bytes: toArrayBuffer(stored.data) }
  }

  /**
   * Whether an agent reply, user message, or tool call location/diff in the session's thread
   * authorizes `text`: in memory first, since a live turn is not stored yet, then in the thread store.
   * Scans newest-first and yields between batches so long live threads cannot stall the event loop.
   */
  async names(sessionId: string, text: string): Promise<boolean> {
    if (!this.core.records.has(sessionId)) return false
    const thread = this.core.live.get(sessionId)?.thread
    if (thread) {
      const fromOrder = thread.order.length > 0
      const keys = fromOrder ? [...thread.order] : Object.keys(thread.byId)
      const initialLen = keys.length
      let sliceStart = performance.now()
      let scanned = 0
      for (let i = keys.length - 1; i >= 0; i--) {
        const entry = thread.byId[keys[i]!]
        if (entry && entryHolds(entry, text)) return true
        scanned++
        if ((scanned & 63) === 0 && i > 0 && performance.now() - sliceStart >= 4) {
          await new Promise<void>((resolve) => setImmediate(resolve))
          if (!this.core.records.has(sessionId)) return false
          sliceStart = performance.now()
        }
      }
      // Also check entries appended to the live thread while yielded above.
      if (fromOrder && this.core.live.get(sessionId)?.thread === thread) {
        for (let i = thread.order.length - 1; i >= initialLen; i--) {
          const entry = thread.byId[thread.order[i]!]
          if (entry && entryHolds(entry, text)) return true
        }
      }
    }
    return (await this.deps.threads?.mentions(sessionId, text)) ?? false
  }

  /** A sent attachment's bytes: from memory until the thread store has them. */
  async storedBlob(sessionId: string, hash: string): Promise<StoredBlob | null> {
    const live = this.core.live.get(sessionId)
    const pending = live?.blobs.get(hash)
    if (pending) return pending
    return (await this.deps.threads?.blob(sessionId, hash)) ?? null
  }

  /** The messages the thread holds, which says whether the turn that ended was the first one. */
  userMessages(live: Live): number {
    let count = 0
    for (const id of live.thread.order) {
      if (live.thread.byId[id]?.kind === 'user') count++
    }
    return count
  }
}
