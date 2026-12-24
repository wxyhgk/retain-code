// Archiving and unarchiving sessions: archive_session, archive_completed_subsessions,
// unarchive_session and the replaced sub-sessions start_session archives.

import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import type { SessionSummary } from '@shared/agent-host'
import type { RemoteToolUnarchiveResult, HostBridgeRef } from '@shared/host-dispatch'
import {
  autoArchiveRefusalMessage,
  type AutoArchiveSettings,
  checkAutoArchivePolicy,
} from '@shared/session-auto-archive'
import type { Caller } from '../artifacts/tools'
import { type Args, excludeArg, hostArg, id, includeFailedArg } from './args'
import { busy, mapHostError, notAllowed, stillRunning, stillRunningHere, workNames } from './errors'
import type { SessionToolParts } from './parts'
import { formatPortErrorMessage } from '@shared/port-rpc'
import type { ChildSlotReservation, SessionToolsDeps, ToolSession } from './types'
import { count, result, titleOf, summaryToToolSession } from './text'
import { isAncestorOf, toolStatus, WORKING } from './status'

export class SessionArchive {
  constructor(
    private readonly deps: Pick<
      SessionToolsDeps,
      | 'agentName'
      | 'archiveAfterTurn'
      | 'archiveNow'
      | 'autoArchiveSettings'
      | 'dispatcher'
      | 'info'
      | 'limits'
      | 'list'
      | 'listAll'
      | 'started'
      | 'unarchive'
      | 'work'
    >,
    private readonly parts: Pick<SessionToolParts, 'bots' | 'slots' | 'targets'>,
  ) {}

  async archive(caller: Caller, o: Args): Promise<CallToolResult> {
    const ownerId = this.parts.targets.ownerId(caller)
    const agentName = caller.external
      ? caller.external.label
      : this.deps.agentName(caller.sessionId)
    const remoteHost = await this.parts.targets.resolveRemoteHost(hostArg(o), true, caller)
    const botId = this.parts.bots.callerBot(caller)
    if (remoteHost && remoteHost.hostId) {
      let targetId = await this.parts.targets.resolveRemoteExternalTarget(
        caller,
        remoteHost,
        id(o, true)!,
        'archive',
      )
      if (botId) {
        const { session } = await this.parts.bots.inspectForBot(remoteHost, targetId, caller)
        targetId = session.id
        if (session.origin === 'bot_main') {
          throw notAllowed('You cannot archive a Bot main conversation.')
        }
        await this.parts.bots.guardBot(caller, botId, session, remoteHost, 'manage')
        const remotePolicy = this.checkAutoArchiveAllowed(session)
        if (!remotePolicy.allowed) {
          throw notAllowed(autoArchiveRefusalMessage(remotePolicy.reason, titleOf(session)))
        }
      }
      try {
        const archived = await this.parts.targets.withRemoteNotFoundFallback(
          caller,
          remoteHost,
          targetId,
          (sid) =>
            this.deps.dispatcher!.archiveRemoteSession(ownerId, remoteHost.hostId!, sid, agentName),
        )
        targetId = archived.id
      } catch (error) {
        mapHostError(error)
      }
      return result(`Archived session ${targetId} on "${remoteHost.name}".`, {
        id: targetId,
        archived: 'now',
      })
    }

    const session = this.parts.targets.localTarget(caller, id(o))
    this.parts.targets.ensureExternalOwnership(caller, session, 'archive')
    if (session.id === caller.sessionId) {
      const policy = this.checkAutoArchiveAllowed(session)
      if (!policy.allowed) {
        throw notAllowed(autoArchiveRefusalMessage(policy.reason, titleOf(session)))
      }
      const running = workNames(this.deps.work(session.id), session.id, true)
      if (running.length > 0) throw stillRunningHere(running)
      this.deps.archiveAfterTurn(session.id, agentName)
      return result(
        `Session ${session.id} will be archived when its turn ends, unless the turn leaves work running.`,
        { id: session.id, archived: 'after_turn' },
      )
    }
    if (session.origin === 'bot_main') {
      throw notAllowed('You cannot archive a Bot main conversation.')
    }
    if (botId) await this.parts.bots.guardBot(caller, botId, session, null, 'manage')
    if (isAncestorOf(caller.sessionId, session.id, (sid) => this.deps.info(sid))) {
      throw notAllowed('You cannot archive an ancestor session.')
    }
    const policy = this.checkAutoArchiveAllowed(session)
    if (!policy.allowed) {
      throw notAllowed(autoArchiveRefusalMessage(policy.reason, titleOf(session)))
    }
    const running = workNames(this.deps.work(session.id), session.id, false)
    if (running.length > 0) throw stillRunning(session, running)
    if (WORKING.has(session.status)) throw busy(session)
    try {
      await this.deps.archiveNow(session.id, agentName)
    } catch (error) {
      mapHostError(error)
    }
    return result(`Archived "${titleOf(session)}" (id: ${session.id}).`, {
      id: session.id,
      archived: 'now',
    })
  }

  /** Evaluates whether a local session can be safely auto-archived as an owned idle child. */
  async checkOwnedIdleChildLocal(
    caller: Caller,
    ownerId: string,
    targetId: string,
    options: { excludeId?: string; includeFailed?: boolean } = {},
  ): Promise<
    { ok: true; session: ToolSession } | { ok: false; id: string; title?: string; reason: string }
  > {
    if (options.excludeId && targetId === options.excludeId) {
      return { ok: false, id: targetId, reason: 'cannot archive the newly started session' }
    }
    if (!caller.external && targetId === caller.sessionId) {
      return { ok: false, id: targetId, reason: 'cannot archive the calling session' }
    }
    const session = this.deps.info(targetId)
    if (!session) {
      return { ok: false, id: targetId, reason: 'not found' }
    }
    const title = titleOf(session)
    if (session.origin === 'subagent') {
      return { ok: false, id: session.id, title, reason: 'managed subagent' }
    }
    if (session.origin === 'bot_main') {
      return { ok: false, id: session.id, title, reason: 'cannot archive a Bot main conversation' }
    }
    if (session.startedBy !== ownerId) {
      return {
        ok: false,
        id: session.id,
        title,
        reason: 'not a sub-session started by this session',
      }
    }
    if (
      !caller.external &&
      isAncestorOf(caller.sessionId, session.id, (sid) => this.deps.info(sid))
    ) {
      return { ok: false, id: session.id, title, reason: 'cannot archive an ancestor session' }
    }
    if (session.archived) {
      return { ok: false, id: session.id, title, reason: 'already archived' }
    }
    const botId = this.parts.bots.callerBot(caller)
    if (botId) {
      try {
        await this.parts.bots.guardBot(caller, botId, session, null, 'manage')
      } catch (error) {
        return {
          ok: false,
          id: session.id,
          title,
          reason: formatPortErrorMessage(error),
        }
      }
    }
    const policy = this.checkAutoArchiveAllowed(session)
    if (!policy.allowed) {
      return {
        ok: false,
        id: session.id,
        title,
        reason: autoArchiveRefusalMessage(policy.reason, title),
      }
    }
    if (WORKING.has(session.status)) {
      return {
        ok: false,
        id: session.id,
        title,
        reason: `still running (${toolStatus(session.status)})`,
      }
    }
    if (options.includeFailed === false && toolStatus(session.status) === 'failed') {
      return { ok: false, id: session.id, title, reason: 'failed (include_failed is false)' }
    }
    const running = workNames(this.deps.work(session.id), session.id, false)
    if (running.length > 0) {
      return {
        ok: false,
        id: session.id,
        title,
        reason: `has running background work (${running.join(', ')})`,
      }
    }
    return { ok: true, session }
  }

  /**
   * Auto-archives idle child sessions named in `start_session(replaces=...)` after the replacement
   * session starts. Never archives running sessions or sessions not owned by the caller.
   */
  async archiveReplacedSubsessions(
    caller: Caller,
    ownerId: string,
    replaces: readonly string[] | undefined,
    newSessionId: string | null,
    remoteHost: HostBridgeRef | null,
  ): Promise<{
    archived: Array<{ id: string; title: string }>
    skipped: Array<{ id: string; title?: string; reason: string }>
    textNote: string
  }> {
    if (!replaces || replaces.length === 0) {
      return { archived: [], skipped: [], textNote: '' }
    }
    const agentName = caller.external
      ? caller.external.label
      : this.deps.agentName(caller.sessionId)
    const botId = this.parts.bots.callerBot(caller)
    const archived: Array<{ id: string; title: string }> = []
    const skipped: Array<{ id: string; title?: string; reason: string }> = []

    for (const targetId of replaces) {
      const localSession = this.deps.info(targetId)
      if (localSession || !remoteHost?.hostId || !this.deps.dispatcher) {
        const check = await this.checkOwnedIdleChildLocal(caller, ownerId, targetId, {
          excludeId: newSessionId ?? undefined,
        })
        if (!check.ok) {
          skipped.push({
            id: check.id,
            ...(check.title ? { title: check.title } : {}),
            reason: check.reason,
          })
          continue
        }
        try {
          await this.deps.archiveNow(check.session.id, agentName)
          archived.push({ id: check.session.id, title: titleOf(check.session) })
        } catch (error) {
          skipped.push({
            id: check.session.id,
            title: titleOf(check.session),
            reason: formatPortErrorMessage(error),
          })
        }
        continue
      }

      if (newSessionId && targetId === newSessionId) {
        skipped.push({ id: targetId, reason: 'cannot archive the newly started session' })
        continue
      }
      if (!this.deps.dispatcher.isRemoteStartedBy(ownerId, remoteHost.hostId, targetId)) {
        skipped.push({ id: targetId, reason: 'not a sub-session started by this session' })
        continue
      }
      try {
        const remoteSession = await this.parts.targets.inspectRemoteSessionInfo(
          remoteHost,
          targetId,
          ownerId,
        )
        const title = titleOf(remoteSession)
        if (remoteSession.origin === 'bot_main') {
          skipped.push({
            id: remoteSession.id,
            title,
            reason: 'cannot archive a Bot main conversation',
          })
          continue
        }
        if (remoteSession.archived) {
          skipped.push({ id: remoteSession.id, title, reason: 'already archived' })
          continue
        }
        if (WORKING.has(remoteSession.status)) {
          skipped.push({
            id: remoteSession.id,
            title,
            reason: `still running (${toolStatus(remoteSession.status)})`,
          })
          continue
        }
        if (botId) {
          await this.parts.bots.guardBot(caller, botId, remoteSession, remoteHost, 'manage')
        }
        const policy = this.checkAutoArchiveAllowed(remoteSession)
        if (!policy.allowed) {
          skipped.push({
            id: remoteSession.id,
            title,
            reason: autoArchiveRefusalMessage(policy.reason, title),
          })
          continue
        }
        await this.deps.dispatcher.archiveRemoteSession(
          ownerId,
          remoteHost.hostId,
          remoteSession.id,
          agentName,
        )
        archived.push({ id: remoteSession.id, title })
      } catch (error) {
        skipped.push({
          id: targetId,
          reason: formatPortErrorMessage(error),
        })
      }
    }

    const notes: string[] = []
    if (archived.length > 0) {
      notes.push(
        `Auto-archived replaced sub-session(s): ${archived.map((item) => `"${item.title}" (${item.id})`).join(', ')}.`,
      )
    }
    if (skipped.length > 0) {
      notes.push(
        `Skipped archiving replaced session(s): ${skipped.map((item) => `${item.id} (${item.reason})`).join(', ')}.`,
      )
    }
    return {
      archived,
      skipped,
      textNote: notes.length > 0 ? ` ${notes.join(' ')}` : '',
    }
  }

  /** Archives all idle/finished sub-sessions started by the caller (local or on a paired host). */
  async archiveCompletedSubsessions(caller: Caller, o: Args): Promise<CallToolResult> {
    const ownerId = this.parts.targets.ownerId(caller)
    const callerInfo = caller.external ? null : this.deps.info(caller.sessionId)
    if (
      callerInfo &&
      callerInfo.startedBy !== null &&
      callerInfo.origin !== 'bot_work' &&
      callerInfo.origin !== 'bot_main'
    ) {
      throw notAllowed('A session started by another session cannot batch-archive sub-sessions.')
    }
    const includeFailed = includeFailedArg(o)
    const excluded = new Set(excludeArg(o) ?? [])
    const agentName = caller.external
      ? caller.external.label
      : this.deps.agentName(caller.sessionId)
    const botId = this.parts.bots.callerBot(caller)
    const remoteHost = await this.parts.targets.resolveRemoteHost(hostArg(o), true, caller)
    const archived: Array<{ id: string; title: string }> = []
    const skipped: Array<{ id: string; title?: string; reason: string }> = []

    if (remoteHost && remoteHost.hostId) {
      let summaries: SessionSummary[]
      try {
        summaries = await this.deps.dispatcher!.listRemoteSessions(remoteHost.hostId)
      } catch (error) {
        mapHostError(error)
      }
      const remoteById = new Map<string, SessionSummary>()
      const remoteChildren = new Map<string, SessionSummary[]>()
      for (const item of summaries) {
        remoteById.set(item.id, item)
        if (!item.parentId) continue
        let list = remoteChildren.get(item.parentId)
        if (!list) {
          list = []
          remoteChildren.set(item.parentId, list)
        }
        list.push(item)
      }
      const archivedSet = new Set<string>()
      const isRemoteArchived = (item: SessionSummary): boolean => {
        let cur: SessionSummary | undefined = item
        const seen = new Set<string>()
        while (cur && !seen.has(cur.id)) {
          if (cur.archivedAt !== null || archivedSet.has(cur.id)) return true
          seen.add(cur.id)
          cur = cur.parentId ? remoteById.get(cur.parentId) : undefined
        }
        return false
      }
      const remoteActiveDescendants = (rootId: string): SessionSummary[] => {
        const out: SessionSummary[] = []
        const seen = new Set<string>([rootId])
        const walk = (id: string): void => {
          for (const rec of remoteChildren.get(id) ?? []) {
            if (seen.has(rec.id)) continue
            seen.add(rec.id)
            if (rec.archivedAt !== null || archivedSet.has(rec.id)) continue
            out.push(rec)
            walk(rec.id)
          }
        }
        walk(rootId)
        return out
      }
      const owned = summaries.filter(
        (item) =>
          item.origin !== 'subagent' &&
          !isRemoteArchived(item) &&
          this.deps.dispatcher!.isRemoteStartedBy(ownerId, remoteHost.hostId!, item.id),
      )
      for (const summary of owned) {
        if (isRemoteArchived(summary)) continue
        const session = summaryToToolSession(summary, true, ownerId)
        const title = titleOf(session)
        if (excluded.has(session.id)) {
          skipped.push({ id: session.id, title, reason: 'excluded' })
          continue
        }
        if (session.origin === 'bot_main') {
          skipped.push({ id: session.id, title, reason: 'cannot archive a Bot main conversation' })
          continue
        }
        if (WORKING.has(session.status) || summary.permissionCount > 0) {
          const reason = WORKING.has(session.status)
            ? toolStatus(session.status)
            : 'awaiting_permission'
          skipped.push({
            id: session.id,
            title,
            reason: `still running (${reason})`,
          })
          continue
        }
        if (!includeFailed && toolStatus(session.status) === 'failed') {
          skipped.push({ id: session.id, title, reason: 'failed (include_failed is false)' })
          continue
        }
        const descendants = remoteActiveDescendants(session.id)
        if (descendants.some((desc) => excluded.has(desc.id))) {
          skipped.push({ id: session.id, title, reason: 'excluded' })
          continue
        }
        if (descendants.some((desc) => desc.origin === 'bot_main')) {
          skipped.push({ id: session.id, title, reason: 'cannot archive a Bot main conversation' })
          continue
        }
        if (descendants.some((desc) => WORKING.has(desc.status) || desc.permissionCount > 0)) {
          skipped.push({ id: session.id, title, reason: 'still running (descendant)' })
          continue
        }
        if (
          !includeFailed &&
          descendants.some(
            (desc) => desc.origin !== 'subagent' && toolStatus(desc.status) === 'failed',
          )
        ) {
          skipped.push({
            id: session.id,
            title,
            reason: 'failed descendant (include_failed is false)',
          })
          continue
        }
        try {
          if (botId) await this.parts.bots.guardBot(caller, botId, session, remoteHost, 'manage')
          const policy = this.checkAutoArchiveAllowed(session)
          if (!policy.allowed) {
            skipped.push({
              id: session.id,
              title,
              reason: autoArchiveRefusalMessage(policy.reason, title),
            })
            continue
          }
          await this.deps.dispatcher!.archiveRemoteSession(
            ownerId,
            remoteHost.hostId,
            session.id,
            agentName,
          )
          archivedSet.add(session.id)
          archived.push({ id: session.id, title })
        } catch (error) {
          skipped.push({
            id: session.id,
            title,
            reason: formatPortErrorMessage(error),
          })
        }
      }
    } else {
      const children = (this.deps.started?.(ownerId) ?? []).filter(
        (item) => item.startedBy === ownerId && item.origin !== 'subagent' && !item.archived,
      )
      const allLocal = this.deps.listAll?.()
      const buildParentIndex = (pool: readonly ToolSession[]): Map<string, ToolSession[]> => {
        const byParent = new Map<string, ToolSession[]>()
        for (const item of pool) {
          if (!item.parentId) continue
          let list = byParent.get(item.parentId)
          if (!list) {
            list = []
            byParent.set(item.parentId, list)
          }
          list.push(item)
        }
        return byParent
      }
      const globalByParent = allLocal ? buildParentIndex(allLocal) : null
      const projectByParent = new Map<string, Map<string, ToolSession[]>>()
      const archivedSet = new Set<string>()
      const isLocalArchived = (item: ToolSession): boolean => {
        if (archivedSet.has(item.id)) return true
        let parentId = item.parentId
        const seen = new Set<string>([item.id])
        while (parentId && !seen.has(parentId)) {
          if (archivedSet.has(parentId)) return true
          seen.add(parentId)
          const parent = this.deps.info(parentId)
          if (parent?.archived) return true
          parentId = parent?.parentId ?? null
        }
        return false
      }
      const localActiveDescendants = (root: ToolSession): ToolSession[] => {
        let byParent = globalByParent
        if (!byParent) {
          byParent = projectByParent.get(root.projectPath) ?? null
          if (!byParent) {
            byParent = buildParentIndex(this.deps.list?.(root.projectPath) ?? [])
            projectByParent.set(root.projectPath, byParent)
          }
        }
        const out: ToolSession[] = []
        const seen = new Set<string>([root.id])
        const walk = (id: string): void => {
          for (const rec of byParent.get(id) ?? []) {
            if (seen.has(rec.id)) continue
            seen.add(rec.id)
            if (rec.archived || archivedSet.has(rec.id)) continue
            out.push(rec)
            walk(rec.id)
          }
        }
        walk(root.id)
        return out
      }
      for (const child of children) {
        if (isLocalArchived(child)) continue
        if (excluded.has(child.id)) {
          skipped.push({ id: child.id, title: titleOf(child), reason: 'excluded' })
          continue
        }
        const check = await this.checkOwnedIdleChildLocal(caller, ownerId, child.id, {
          includeFailed,
        })
        if (!check.ok) {
          skipped.push({
            id: check.id,
            ...(check.title ? { title: check.title } : {}),
            reason: check.reason,
          })
          continue
        }
        const descendants = localActiveDescendants(check.session)
        if (descendants.some((desc) => excluded.has(desc.id))) {
          skipped.push({ id: check.session.id, title: titleOf(check.session), reason: 'excluded' })
          continue
        }
        if (descendants.some((desc) => desc.origin === 'bot_main')) {
          skipped.push({
            id: check.session.id,
            title: titleOf(check.session),
            reason: 'cannot archive a Bot main conversation',
          })
          continue
        }
        if (descendants.some((desc) => WORKING.has(desc.status))) {
          skipped.push({
            id: check.session.id,
            title: titleOf(check.session),
            reason: 'still running (descendant)',
          })
          continue
        }
        if (
          !includeFailed &&
          descendants.some(
            (desc) => desc.origin !== 'subagent' && toolStatus(desc.status) === 'failed',
          )
        ) {
          skipped.push({
            id: check.session.id,
            title: titleOf(check.session),
            reason: 'failed descendant (include_failed is false)',
          })
          continue
        }
        try {
          await this.deps.archiveNow(check.session.id, agentName)
          archivedSet.add(check.session.id)
          archived.push({ id: check.session.id, title: titleOf(check.session) })
        } catch (error) {
          skipped.push({
            id: check.session.id,
            title: titleOf(check.session),
            reason: formatPortErrorMessage(error),
          })
        }
      }
    }

    const where = remoteHost ? ` on "${remoteHost.name}"` : ''
    const parts: string[] = []
    if (archived.length > 0) {
      parts.push(
        `Archived ${count(archived.length, 'completed sub-session', 'completed sub-sessions')}${where}: ` +
          `${archived.map((item) => `"${item.title}" (${item.id})`).join(', ')}.`,
      )
    } else {
      parts.push(`No completed sub-sessions to archive${where}.`)
    }
    if (skipped.length > 0) {
      parts.push(
        `Skipped ${count(skipped.length, 'sub-session', 'sub-sessions')}: ` +
          `${skipped.map((item) => `${item.title ? `"${item.title}" (${item.id})` : item.id} — ${item.reason}`).join(', ')}.`,
      )
    }
    return result(parts.join(' '), { archived, skipped })
  }

  /** Evaluates auto-archive policy for `archive_session`; omitted settings stay permissive in isolated unit tests. */
  private checkAutoArchiveAllowed(session: ToolSession) {
    const settings: AutoArchiveSettings = this.deps.autoArchiveSettings?.() ?? {
      finishedSessions: true,
      finishedBotWork: true,
    }
    return checkAutoArchivePolicy({
      origin: session.origin,
      parentId: session.parentId,
      startedBy: session.startedBy,
      settings,
    })
  }

  /** 检查目标会话是否位于已归档的 Bot 主对话子树下，防止经子会话间接解除 Bot 主对话归档。 */
  private hasArchivedBotMainAncestor(session: ToolSession): boolean {
    let cursor: ToolSession | null = session
    const seen = new Set<string>([session.id])
    while (cursor.parentId && !seen.has(cursor.parentId)) {
      seen.add(cursor.parentId)
      const parent = this.deps.info(cursor.parentId)
      if (!parent) break
      if (parent.origin === 'bot_main' && parent.archived) return true
      cursor = parent
    }
    return false
  }

  /** 取消归档指定会话（支持本机与已配对远端主机，幂等，权限与未归档子会话上限对齐 archive_session）。 */
  async unarchive(caller: Caller, o: Args): Promise<CallToolResult> {
    const ownerId = this.parts.targets.ownerId(caller)
    const callerInfo = this.deps.info(caller.sessionId)
    // 派生叶节点子会话不允许取消归档会话，仅由顶层编排会话、Bot 或外部 MCP 受控调用。
    if (
      callerInfo &&
      callerInfo.startedBy !== null &&
      callerInfo.origin !== 'bot_work' &&
      callerInfo.origin !== 'bot_main'
    ) {
      throw notAllowed('A session started by another session cannot unarchive sessions.')
    }
    const targetId = id(o, true)!
    const remoteHost = await this.parts.targets.resolveRemoteHost(hostArg(o), true, caller)
    const botId = this.parts.bots.callerBot(caller)
    if (remoteHost && remoteHost.hostId) {
      let resolvedTargetId = await this.parts.targets.resolveRemoteExternalTarget(
        caller,
        remoteHost,
        targetId,
        'unarchive',
      )
      let inspectedSession: ToolSession | null = null
      if (botId) {
        const { session } = await this.parts.bots.inspectForBot(
          remoteHost,
          resolvedTargetId,
          caller,
        )
        resolvedTargetId = session.id
        inspectedSession = session
        if (session.origin === 'bot_main') {
          throw notAllowed('You cannot unarchive a Bot main conversation.')
        }
        await this.parts.bots.guardBot(caller, botId, session, remoteHost, 'manage')
      }
      let remoteUnarchiveSlot: ChildSlotReservation | null = null
      const unarchivedLimit = this.deps.limits().unarchived
      if (unarchivedLimit !== null) {
        const atLimit = this.parts.slots.atUnarchivedLimit(ownerId, unarchivedLimit)
        if (atLimit) {
          if (
            !this.deps.dispatcher!.isRemoteStartedBy(ownerId, remoteHost.hostId, resolvedTargetId)
          ) {
            const fallback = await this.parts.targets.resolveRemoteByAcpSessionId(
              caller,
              remoteHost,
              resolvedTargetId,
            )
            if (fallback) resolvedTargetId = fallback
          }
          if (
            this.deps.dispatcher!.isRemoteStartedBy(ownerId, remoteHost.hostId, resolvedTargetId)
          ) {
            const remoteSession =
              inspectedSession ??
              (await this.parts.targets.inspectRemoteSessionInfo(
                remoteHost,
                resolvedTargetId,
                ownerId,
              ))
            if (remoteSession.archived) {
              remoteUnarchiveSlot = await this.parts.slots.reserveUnarchiveSlot(ownerId, {
                ownerIsSelf: true,
              })
            }
          }
        } else if (
          this.deps.dispatcher!.isRemoteStartedBy(ownerId, remoteHost.hostId, resolvedTargetId)
        ) {
          remoteUnarchiveSlot = await this.parts.slots.reserveUnarchiveSlot(ownerId, {
            ownerIsSelf: true,
          })
        }
      }
      let outcome: RemoteToolUnarchiveResult
      try {
        const res = await this.parts.targets.withRemoteNotFoundFallback(
          caller,
          remoteHost,
          resolvedTargetId,
          (sid) => this.deps.dispatcher!.unarchiveRemoteSession(remoteHost.hostId!, sid),
        )
        resolvedTargetId = res.id
        outcome = res.value
      } catch (error) {
        mapHostError(error)
      } finally {
        if (remoteUnarchiveSlot) this.parts.slots.releaseChildSlot(remoteUnarchiveSlot)
      }
      const message = outcome.unarchived
        ? `Unarchived session ${resolvedTargetId} on "${remoteHost.name}".`
        : `Session ${resolvedTargetId} on "${remoteHost.name}" is already unarchived.`
      return result(message, { id: resolvedTargetId, unarchived: outcome.unarchived })
    }

    const session = this.parts.targets.localTarget(caller, targetId)
    this.parts.targets.ensureExternalOwnership(caller, session, 'unarchive')
    if (session.origin === 'bot_main' || this.hasArchivedBotMainAncestor(session)) {
      throw notAllowed('You cannot unarchive a Bot main conversation.')
    }
    if (botId) await this.parts.bots.guardBot(caller, botId, session, null, 'manage')
    if (isAncestorOf(caller.sessionId, session.id, (sid) => this.deps.info(sid))) {
      throw notAllowed('You cannot unarchive an ancestor session.')
    }
    if (!session.archived) {
      return result(`"${titleOf(session)}" (id: ${session.id}) is already unarchived.`, {
        id: session.id,
        unarchived: false,
      })
    }
    let localUnarchiveSlot: ChildSlotReservation | null = null
    if (session.startedBy !== null && session.origin !== 'subagent') {
      const starterId = session.startedBy
      localUnarchiveSlot = await this.parts.slots.reserveUnarchiveSlot(starterId, {
        ownerIsSelf: starterId === ownerId,
        parentId: starterId,
      })
    }
    try {
      await this.deps.unarchive(session.id)
    } catch (error) {
      mapHostError(error)
    } finally {
      if (localUnarchiveSlot) this.parts.slots.releaseChildSlot(localUnarchiveSlot)
    }
    const updated = this.deps.info(session.id) ?? session
    return result(`Unarchived "${titleOf(updated)}" (id: ${updated.id}).`, {
      id: updated.id,
      unarchived: true,
    })
  }
}
