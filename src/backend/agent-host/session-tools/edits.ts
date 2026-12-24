// The tools that change a session's title, read state and visibility: rename_session,
// mark_session_read and set_session_visibility.

import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import type { Caller } from '../artifacts/tools'
import { type Args, hostArg, id, title, visibilityArg } from './args'
import { mapHostError, notAllowed } from './errors'
import type { SessionToolParts } from './parts'
import type { SessionToolsDeps, ToolMarkReadResult } from './types'
import { infoOf, result, titleOf, summaryToToolSession, sessionActiveWork } from './text'
import { isAncestorOf } from './status'

export class SessionEdits {
  constructor(
    private readonly deps: Pick<
      SessionToolsDeps,
      'dispatcher' | 'info' | 'markRead' | 'rename' | 'setBotWorkVisibility'
    >,
    private readonly parts: Pick<SessionToolParts, 'botMainStarts' | 'bots' | 'targets'>,
  ) {}

  async rename(caller: Caller, o: Args): Promise<CallToolResult> {
    const ownerId = this.parts.targets.ownerId(caller)
    const value = title(o)
    const remoteHost = await this.parts.targets.resolveRemoteHost(hostArg(o), true, caller)
    const botId = this.parts.bots.callerBot(caller)
    if (remoteHost && remoteHost.hostId) {
      let targetId = await this.parts.targets.resolveRemoteExternalTarget(
        caller,
        remoteHost,
        id(o, true)!,
        'rename',
      )
      if (botId) {
        const { session } = await this.parts.bots.inspectForBot(remoteHost, targetId, caller)
        targetId = session.id
        await this.parts.bots.guardBot(caller, botId, session, remoteHost, 'manage')
      }
      try {
        const renamed = await this.parts.targets.withRemoteNotFoundFallback(
          caller,
          remoteHost,
          targetId,
          (sid) => this.deps.dispatcher!.renameRemoteSession(remoteHost.hostId!, sid, value),
        )
        targetId = renamed.id
        const inspected = await this.deps.dispatcher!.inspectRemoteSession(
          remoteHost.hostId,
          targetId,
        )
        const updated = summaryToToolSession(
          inspected.summary,
          this.deps.dispatcher!.isRemoteStartedBy(ownerId, remoteHost.hostId, targetId),
          ownerId,
        )
        return result(
          `Renamed session ${updated.id} on "${remoteHost.name}" to "${value}".`,
          infoOf(
            updated,
            ownerId,
            undefined,
            undefined,
            undefined,
            {
              hostId: remoteHost.hostId,
              hostName: remoteHost.name,
            },
            undefined,
            undefined,
            sessionActiveWork(updated, inspected.runningWork),
          ),
        )
      } catch (error) {
        mapHostError(error)
      }
    }
    const session = this.parts.targets.localTarget(caller, id(o))
    this.parts.targets.ensureExternalOwnership(caller, session, 'rename')
    if (session.origin === 'bot_main' && session.id !== caller.sessionId) {
      throw notAllowed('You cannot rename a Bot main conversation.')
    }
    if (botId && session.id !== caller.sessionId) {
      await this.parts.bots.guardBot(caller, botId, session, null, 'manage')
    }
    const ownSession = !caller.external && session.id === caller.sessionId
    const normalized = value.trim().replace(/\s+/g, ' ')
    if (ownSession) this.deps.rename(session.id, normalized, { ownSession: true })
    else this.deps.rename(session.id, normalized)
    const updated = this.deps.info(session.id) ?? session
    const actual = titleOf(updated)
    const updatedWork = sessionActiveWork(updated, this.parts.botMainStarts.localWork(updated.id))
    if (!ownSession && actual !== normalized && updated.title !== null) {
      return result(
        `Kept the user's title "${actual}" for session ${updated.id} (user titles take precedence over agent renames of other sessions).`,
        infoOf(
          updated,
          ownerId,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          updatedWork,
        ),
      )
    }
    return result(
      `Renamed session ${updated.id} to "${actual}".`,
      infoOf(
        updated,
        ownerId,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        updatedWork,
      ),
    )
  }

  /** 受控清除目标会话的未读状态（支持本机与已配对远端主机，严禁清除待审批或报错状态）。 */
  async markRead(caller: Caller, o: Args): Promise<CallToolResult> {
    const callerInfo = this.deps.info(caller.sessionId)
    // 派生叶节点子会话不应擅自消除自身或父/兄弟会话的未读提醒，仅由编排会话或 Bot 受控调用。
    if (
      callerInfo &&
      callerInfo.startedBy !== null &&
      callerInfo.origin !== 'bot_work' &&
      callerInfo.origin !== 'bot_main'
    ) {
      throw notAllowed('A session started by another session cannot mark sessions as read.')
    }
    const remoteHost = await this.parts.targets.resolveRemoteHost(hostArg(o), true, caller)
    const botId = this.parts.bots.callerBot(caller)
    if (remoteHost && remoteHost.hostId) {
      let targetId = await this.parts.targets.resolveRemoteExternalTarget(
        caller,
        remoteHost,
        id(o, true)!,
        'mark as read',
      )
      if (botId) {
        const { session } = await this.parts.bots.inspectForBot(remoteHost, targetId, caller)
        targetId = session.id
        await this.parts.bots.guardBot(caller, botId, session, remoteHost, 'manage')
      }
      let outcome: ToolMarkReadResult
      try {
        const res = await this.parts.targets.withRemoteNotFoundFallback(
          caller,
          remoteHost,
          targetId,
          (sid) => this.deps.dispatcher!.markRemoteSessionRead(remoteHost.hostId!, sid),
        )
        targetId = res.id
        outcome = res.value
      } catch (error) {
        mapHostError(error)
      }
      const text = outcome.cleared
        ? `Marked session ${targetId} on "${remoteHost.name}" as read.`
        : `Session ${targetId} on "${remoteHost.name}" is already read.`
      return result(text, {
        id: targetId,
        cleared: outcome.cleared,
        attention: outcome.attention,
        when: outcome.when,
      })
    }

    const session = this.parts.targets.localTarget(caller, id(o))
    this.parts.targets.ensureExternalOwnership(caller, session, 'mark as read')
    const isSelf = session.id === caller.sessionId
    if (!isSelf) {
      if (session.origin === 'bot_main') {
        throw notAllowed('You cannot mark a Bot main conversation as read.')
      }
      if (botId) await this.parts.bots.guardBot(caller, botId, session, null, 'manage')
      if (isAncestorOf(caller.sessionId, session.id, (sid) => this.deps.info(sid))) {
        throw notAllowed('You cannot mark an ancestor session as read.')
      }
    }
    let outcome: ToolMarkReadResult
    try {
      outcome = this.deps.markRead(session.id, { deferIfRunning: isSelf })
    } catch (error) {
      mapHostError(error)
    }
    const text =
      outcome.when === 'after_turn'
        ? `Session ${session.id} will stay marked as read when its turn ends, unless it fails or needs user input.`
        : outcome.cleared
          ? `Marked "${titleOf(session)}" (id: ${session.id}) as read.`
          : `"${titleOf(session)}" (id: ${session.id}) is already read.`
    return result(text, {
      id: session.id,
      cleared: outcome.cleared,
      attention: outcome.attention,
      when: outcome.when,
    })
  }

  /** 原地切换所属 Bot 自己创建的项目工作会话的可见性（`bot_private` ↔ `project`），仅允许主人直连的 `bot_main` 调用。 */
  async setVisibility(caller: Caller, o: Args): Promise<CallToolResult> {
    if (caller.external) {
      throw notAllowed(
        'set_session_visibility is only available to owner-direct Bot conversations.',
      )
    }
    const botId = this.parts.bots.callerBot(caller)
    const callerInfo = this.deps.info(caller.sessionId)
    if (!botId || callerInfo?.origin !== 'bot_main' || !this.parts.bots.isOwnerDirectBot(caller)) {
      throw notAllowed(
        'Only an owner-direct Bot main conversation can change the visibility of its work sessions.',
      )
    }
    const visibility = visibilityArg(o, true)!
    const remoteHost = await this.parts.targets.resolveRemoteHost(hostArg(o), true, caller)
    if (remoteHost && remoteHost.hostId) {
      const rawTargetId = id(o, true)!
      const { session } = await this.parts.bots.inspectForBot(remoteHost, rawTargetId, caller)
      if (session.origin !== 'bot_work' || session.botId !== botId) {
        throw notAllowed('set_session_visibility applies only to this Bot’s own work sessions.')
      }
      if (!session.projectPath || session.scratch) {
        throw notAllowed('Only project-scoped Bot work sessions can change project visibility.')
      }
      const level = this.parts.bots.botLevelFor(caller, session, remoteHost)
      if (level === null || level === 'read') {
        throw notAllowed(
          `Changing work session visibility in ${session.projectOwner ?? session.projectPath} requires write, commands, or full access.`,
        )
      }
      try {
        await this.deps.dispatcher!.setRemoteSessionVisibility(
          remoteHost.hostId,
          session.id,
          visibility,
        )
      } catch (error) {
        mapHostError(error)
      }
      const desc =
        visibility === 'project'
          ? `Moved "${titleOf(session)}" (id: ${session.id}) on "${remoteHost.name}" to the project list (collaborative).`
          : `Moved "${titleOf(session)}" (id: ${session.id}) on "${remoteHost.name}" back to Bot private.`
      return result(desc, { id: session.id, visibility })
    }
    const session = this.parts.targets.localTarget(caller, id(o, true))
    if (session.origin !== 'bot_work' || session.botId !== botId) {
      throw notAllowed('set_session_visibility applies only to this Bot’s own work sessions.')
    }
    if (!session.projectPath || session.scratch) {
      throw notAllowed('Only project-scoped Bot work sessions can change project visibility.')
    }
    const level = this.parts.bots.botLevelFor(caller, session, null)
    if (level === null || level === 'read') {
      throw notAllowed(
        `Changing work session visibility in ${session.projectOwner ?? session.projectPath} requires write, commands, or full access.`,
      )
    }
    if (!this.deps.setBotWorkVisibility) {
      throw notAllowed('Changing Bot work session visibility is not available on this host.')
    }
    try {
      this.deps.setBotWorkVisibility(session.id, visibility)
    } catch (error) {
      mapHostError(error)
    }
    const desc =
      visibility === 'project'
        ? `Moved "${titleOf(session)}" (id: ${session.id}) to the project list (collaborative).`
        : `Moved "${titleOf(session)}" (id: ${session.id}) back to Bot private.`
    return result(desc, { id: session.id, visibility })
  }
}
