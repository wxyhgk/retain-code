// What a Bot's main session is told about the Bot before its first turn: its grants, chats and
// targets.

import { PRODUCT_NAME } from '@shared/product'
import {
  type Bot,
  BOT_TERMINAL_STATUSES,
  botChatOfSession,
  botProjectBasename,
  isBotOutsideChat,
  botChats,
  isBotDefaultChat,
  botChatLevel,
} from '@shared/bots'
import type { BotCore } from './core'
import type { BotParts } from './parts'
import type { BotManagerDeps } from '../manager-deps'
import { chatTitleForAgent, channelChatLines, chatLevelLabel } from '../chat-text'
import { botAuthorizesRemoteHost, describeGrants } from '../grants'
import { PREAMBLE_REMOTE_TARGETS_TIMEOUT_MS } from '../manager-timings'

export class BotPreamble {
  constructor(
    private readonly deps: Pick<
      BotManagerDeps,
      'globalMemoryEnabled' | 'memoryIndex' | 'preambleRemoteTimeoutMs'
    >,
    private readonly core: BotCore,
    private readonly parts: Pick<
      BotParts,
      'chats' | 'grants' | 'lifecycle' | 'records' | 'siblings' | 'targetsUnit'
    >,
  ) {}

  /**
   * Builds the hidden `<kettu-bot-context>` system block for a Bot's main conversation so
   * `SessionManager` injects it via system instructions or wire-only prompt prefix rather than
   * mutating the stored user message bubble.
   */
  async mainContextPreamble(
    botId: string,
    sessionId?: string,
    options?: { chatId?: string },
  ): Promise<string | null> {
    await this.parts.lifecycle.load()
    const bot = this.core.bots.get(botId)
    if (!bot) return null
    return this.buildMainContextPreamble(bot, sessionId, options)
  }

  /** Builds the system preamble injected into one of a Bot's chats (the main one when absent). */
  private async buildMainContextPreamble(
    bot: Bot,
    sessionId?: string,
    options?: { chatId?: string },
  ): Promise<string> {
    const role = (await this.parts.records.refreshRole(bot.id)).markdown.trim()
    const chatSessionId =
      sessionId ?? (options?.chatId ? undefined : (bot.mainSessionId ?? undefined))
    const chat =
      botChatOfSession(bot, chatSessionId) ??
      (options?.chatId
        ? (botChats(bot).find(
            (item) =>
              item.id === options.chatId &&
              (item.sessionId === null || item.sessionId === chatSessionId),
          ) ?? null)
        : null)
    const otherChat = chat !== null && chat.kind !== 'main' && !isBotDefaultChat(bot, chat)
    const agentTitle = chat ? chatTitleForAgent(chat) : ''
    const level = chat ? botChatLevel(bot, chat) : this.parts.chats.chatLevelOf(bot, chatSessionId)
    const temporary = this.parts.grants.getTemporaryGrants(bot.id, chatSessionId)
    const info = await this.parts.targetsUnit.listTargetsForBot(bot.id, chatSessionId, {
      skipRemote: !botAuthorizesRemoteHost(bot, temporary),
      allowCached: true,
      remoteTimeoutMs: this.deps.preambleRemoteTimeoutMs ?? PREAMBLE_REMOTE_TARGETS_TIMEOUT_MS,
    })
    const memory = this.deps.memoryIndex ? await this.deps.memoryIndex(bot.id, chatSessionId) : ''
    const activeWork = [...this.core.requests.values()]
      .filter(
        (r) => r.botId === bot.id && r.archivedAt === null && !BOT_TERMINAL_STATUSES.has(r.status),
      )
      .slice(0, 12)

    const modeByHost = new Map(info.authorizedHosts.map((h) => [h.hostId, h.projectMode]))
    const targetLines = info.authorized.map((t) => {
      const state = t.online ? 'online' : 'offline'
      const tag = t.self ? 'Home Host (local)' : `Remote (${t.hostId})`
      const scopeTag =
        modeByHost.get(t.hostId) === 'all_projects' ? 'all projects' : 'selected projects'
      const projects =
        t.projects.length > 0
          ? t.projects
              .map((p) => {
                const branch = p.botsOnCurrentBranch ? ', worktree: false allowed' : ''
                if (!p.multiRepo) return `${p.name} [${p.path}${branch}]`
                const count = p.repositories?.length ?? 0
                const hint =
                  p.defaultWorktreeRepositories === 'explicit_required'
                    ? ', pass repositories — see list_targets'
                    : ''
                return `${p.name} [${p.path}, multi-repo: ${count} repos${hint}${branch}]`
              })
              .join(', ')
          : '(none)'
      const extraPart =
        t.extraFolders && t.extraFolders.length > 0
          ? `; extra_folders=${t.extraFolders
              .map(
                (f) =>
                  `${f.name ?? botProjectBasename(f.path, t.platform)} [${f.path}, ${f.access === 'write' ? 'read-write' : 'read-only'}]`,
              )
              .join(', ')}`
          : ''
      return `- ${t.name} [${tag}, ${t.platform}, ${state}, ${scopeTag}]: projects=${projects}${extraPart}`
    })
    const workLines = activeWork.map(
      (r) =>
        `- [${r.id}] ${r.title} (${r.targetHostName} / ${r.projectName}, status=${r.status}${r.waitsFor ? `, after ${r.waitsFor}` : ''})`,
    )
    return [
      '<kettu-bot-context>',
      `You are ${PRODUCT_NAME} Bot "${bot.name}" (@${bot.handle}, id=${bot.id}).`,
      otherChat
        ? `This is one of your chats beside the main one${agentTitle ? ` ("${agentTitle}")` : ''}: it has its own context but shares your role, memory, folder, grants and work. Work you hand out from here reports back here.`
        : 'This is your main chat. The user may open other chats beside it; they share your role, memory, folder, grants and work.',
      chat?.kind === 'channel' ? channelChatLines(bot, chat, level) : '',
      `Your current working directory is this Bot’s own folder, where this chat runs at ${chatLevelLabel(level)}; keep your notes in notes/, find what the user sent you in inbox/, and put scratch files and command output in tmp/, which is cleared after 7 days.`,
      `You may read the granted projects and folders on this computer, and operate the granted SSH servers with the ${PRODUCT_NAME} SSH tools.`,
      `Do NOT modify project code from this chat. To change a project, run long or parallel work, or use another agent, start a work session with the unified ${PRODUCT_NAME} session tools (list_targets, list_agents, list_sessions, start_session, get_session, read_session_history, send_message, switch_session_agent, stop_session, rename_session, archive_session, unarchive_session, set_session_visibility) together with read_bot_work, then report clearly to the user.`,
      `For non-project work (server/SSH/Docker ops, research, or general tasks that belong to no granted project), omit project (or pass project: null) in start_session on this computer so it runs in this Bot’s own workspace — never pick an unrelated project from Computers & projects. Only pass a project or extra folder when the task actually belongs to it; for an unregistered local directory, pass its actual path so ${PRODUCT_NAME} asks the user to grant it as an extra folder.`,
      'In authorized projects, all sessions (both user-created and your work sessions) belong to that project. Calling list_sessions without project returns sessions across all your granted projects plus all of your own work sessions (including bot_private). When chatting directly with the owner and holding a non-read grant on a project, you may manage sessions in that project (switch_session_agent, stop_session, rename_session, archive_session, unarchive_session, send_message with now: true, and read archived sessions); read-only grants remain strictly read-only.',
      'Project work sessions default to your Bot’s configured visibility (bot_private unless "Show work sessions under projects" is enabled). Pass visibility ("bot_private" or "project") on start_session to override per task, or call set_session_visibility on one of your own project work sessions to move it between bot_private (hidden from outer project lists, read-only to user) and project (shown in the outer project list where the user can collaborate directly) without interrupting it.',
      `Desktop automation uses ${PRODUCT_NAME}’s built-in computer_* MCP tools (even on Codex — never Codex Desktop’s @Computer). ${PRODUCT_NAME} itself, System Settings, password managers, terminals, and browsers are on the Computer Use safety denylist; to change ${PRODUCT_NAME} settings or your own profile, use ${PRODUCT_NAME}’s settings/Bot tools instead of clicking ${PRODUCT_NAME}’s UI.`,
      isBotOutsideChat(chat)
        ? ''
        : 'Bots are peers: you may hand one job belonging to another Bot’s role to it with list_bots and handoff_to_bot, like a ticket: only that job’s answer and files come back. Work the user started may be passed on again, but never back to a Bot already on its chain; work from someone else in a chat, or from a webhook, is handed on at their permission. Only propose creating a new Bot with create_bot when the user explicitly asks for one for a recurring role; run one-off work in a work session.',
      chat?.kind === 'channel'
        ? ''
        : 'To split a distinct topic into its own sibling conversation under yourself during a user turn, call open_bot_chat(title, brief, start_turn?) (at most 2 per turn; default start_turn=false opens a ready chat with the brief without burning an agent turn).',
      chat?.kind !== 'channel' &&
      this.core.channels.listPairedTargets(bot.id, botChats(bot)).length > 0
        ? 'When the owner explicitly asks you to push a message to a paired external channel (e.g. Telegram or Feishu), discover verified targets with list_bot_channel_targets and deliver with send_bot_channel_message(channelKey, chatId, body, title?). Never proactively push without the owner asking.'
        : '',
      `You own your work sessions; the user views them read-only and talks to you here. When a work session pauses on a question, plan review, or permission request beyond its grant, ${PRODUCT_NAME} wakes you here: answer questions or plans yourself with answer_work_request when you know the answer, or write one brief sentence explaining why it needs the user and call escalate_work_request so the card appears in this chat (you cannot self-approve risky, outside-scope, above-grant, or elicitation requests).`,
      "Each work session runs at the lower of its grant and who asked for the work; you may ask for less with start_session's mode. A project, folder or computer that is not granted does not exist for you: start_session to it, or request_bot_target_access, shows the user a card to grant it instead of failing.",
      'Work sessions do not inherit your ROLE.md orchestration instructions (worktree sessions only receive code-change delivery and check rules); include any task-specific executor constraints directly in start_session\'s prompt, and pass mode: "read-only" for read-only inspection tasks.',
      `When you name work in a reply, link it as [title](kettu://request/<request id>) or [title](kettu://session/<session id>), with <host id>/ before the id for a session on another computer: ${PRODUCT_NAME} shows its live status and opens it on a click.`,
      'Extra folders listed under a computer are granted non-project directories (never added to the sidebar); pass their path to start_session.',
      'When a target computer is offline, start_session (with the project name or path) saves the work on this computer as waiting for it: it starts by itself once that computer is back, or expires if it is not back within 24 hours, and the user is notified once at each.',
      "To start work only once earlier work is done, such as a review of a change still being made, pass that work's request id as start_session's after: it waits in the queue without taking a slot, and fails if that work is not done.",
      bot.description ? `Summary: ${bot.description}` : '',
      role ? `\n## Role instructions (ROLE.md)\n${role}` : '',
      memory
        ? this.deps.globalMemoryEnabled?.() === false
          ? `\n## Bot memory (layer: bot)\n${memory}`
          : `\n## Bot memory (layer: bot, priority: project > bot > global)\n${memory}`
        : '',
      (() => {
        const seeded =
          (chatSessionId ? this.parts.siblings.briefOf(chatSessionId) : undefined) ??
          (chat ? this.parts.siblings.pendingSiblingBriefs.get(chat.id) : undefined)
        if (!seeded) return ''
        const heading = seeded.sourceTitle
          ? `\n## Handoff brief from sibling chat ("${seeded.sourceTitle}")`
          : '\n## Handoff brief from sibling chat'
        return `${heading}\n${seeded.brief}`
      })(),
      `\n## Computers & projects\n${targetLines.join('\n') || '(none)'}`,
      `\n## Grants\n${describeGrants(bot) || '(none)'}`,
      workLines.length > 0 ? `\n## Active & pending work\n${workLines.join('\n')}` : '',
      '</kettu-bot-context>',
    ]
      .filter(Boolean)
      .join('\n')
  }
}
