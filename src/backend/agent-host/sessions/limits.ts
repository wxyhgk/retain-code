// What happens when a session's quota runs out: its agent's own rule carries it to another agent,
// waits for the reset or stops (`at-limit.ts`). This part hands the controller what it needs of
// the other parts, and tells the task engine how a step session stands.

import type { SessionRecord } from '../storage'
import { AtLimitController } from './at-limit'
import type { SessionCore } from './core'
import type { SessionManagerDeps } from './deps'
import { stepLimit } from './notices'
import type { SessionParts } from './parts'

export class SessionLimits extends AtLimitController {
  /** Sessions whose latest failed turn was explicitly classified as non-limit (blocks delayed turnLimited upgrades). */
  readonly nonLimitFailedTurns: Set<string>

  constructor(
    private readonly deps: SessionManagerDeps,
    core: SessionCore,
    parts: Pick<
      SessionParts,
      | 'activity'
      | 'botSessions'
      | 'checkpoints'
      | 'compact'
      | 'create'
      | 'interSession'
      | 'pluginRouting'
      | 'prompts'
      | 'providers'
      | 'queue'
      | 'release'
      | 'reports'
      | 'rewind'
      | 'startOptions'
      | 'summaries'
      | 'switching'
      | 'turns'
    >,
  ) {
    const nonLimitFailedTurns = new Set<string>()
    super({
      deps,
      records: core.records,
      live: core.live,
      nonLimitFailedTurns,
      pluginRouting: () => parts.pluginRouting,
      isStopped: () => core.stopped,
      now: () => core.now(),
      isArchived: (record) => core.isArchived(record),
      isLiveCurrent: (sessionId, live) => parts.switching.isLiveCurrent(sessionId, live),
      hasActiveTransition: (live) => parts.switching.hasActiveTransition(live),
      isTeardownPending: (sessionId) => parts.switching.isTeardownPending(sessionId),
      blockingWaitingCount: (live) => parts.compact.blockingWaitingCount(live),
      recordOf: (sessionId) => core.recordOf(sessionId),
      assertRegistered: (sessionId) => parts.prompts.assertRegistered(sessionId),
      knownOptionsOf: (agentId) => parts.startOptions.knownOptionsOf(agentId),
      startModeOf: (agentId) => parts.startOptions.startModeOf(agentId),
      resolveInitialProvider: (agentId, provider, options) =>
        parts.providers.resolveInitialProvider(agentId, provider, options),
      modelOptionOf: (config, summaryModel) => parts.turns.modelOptionOf(config, summaryModel),
      allowsAgentFullAccess: (agentId) => parts.startOptions.allowsAgentFullAccess(agentId),
      titleOf: (liveOrRecord) =>
        'thread' in liveOrRecord
          ? core.titleOf(liveOrRecord)
          : (liveOrRecord.customTitle ??
            core.effectiveRecordTitle(liveOrRecord, liveOrRecord.title) ??
            deps.agents.name(liveOrRecord.agentId)),
      summary: (sessionId) => parts.summaries.summary(sessionId),
      nextId: (live) => core.nextId(live),
      emit: (live, patches) => void core.emit(live, patches),
      update: (live, changes) => core.update(live, changes),
      persist: (live) => core.persist(live),
      saveIndex: (sessionId) => core.saveIndex(sessionId),
      touch: (sessionId) => core.touch(sessionId),
      tellStepLimit: (record) => this.tellStepLimit(record),
      beginHandoff: (live) => parts.switching.beginHandoff(live),
      isHandoffOwned: (live, token, generation) =>
        parts.switching.isHandoffOwned(live, token, generation),
      applyRewind: (live) => parts.rewind.applyRewind(live),
      handOver: (...args) => parts.switching.handOver(...args),
      applyBotChatLevelToTakeover: (live) => parts.botSessions.applyBotChatLevelToTakeover(live),
      refreshRelease: (live) => parts.release.refreshRelease(live),
      resumeDeferredDispatch: (live) => parts.switching.resumeDeferredDispatch(live),
      startTurn: (...args) => void parts.turns.startTurn(...args),
      sendPrompt: (...args) => void parts.prompts.sendPrompt(...args),
      sendFromKettu: (sessionId, text, guard) => parts.create.sendFromKettu(sessionId, text, guard),
      drainQueue: (live, chosen) => parts.queue.drainQueue(live, chosen),
      pauseQueue: (live) => parts.queue.pauseQueue(live),
      cancelInterSessionTimer: (live) => parts.activity.cancelInterSessionTimer(live),
      giveBack: (live, turn) => parts.turns.giveBack(live, turn),
      reportRun: (live, result) => parts.reports.reportRun(live, result),
      reportStep: (live, turn, ok, error) => parts.reports.reportStep(live, turn, ok, error),
      resolveAutoFixTurn: (sessionId, result) =>
        parts.reports.resolveAutoFixTurn(sessionId, result),
      revive: (sessionId) => parts.release.revive(sessionId),
      readPage: (record, fn) => parts.checkpoints.readPage(record, fn),
      interSessionKindOfEntry: (thread, entry) =>
        parts.interSession.interSessionKindOfEntry(thread, entry),
      descendantSubagentCount: (sessionId) => core.descendants(sessionId, 'subagent').length,
    })
    this.nonLimitFailedTurns = nonLimitFailedTurns
  }

  /** Tells the task engine how a step session's last turn stands against a plan limit now. */
  tellStepLimit(record: SessionRecord): void {
    if (record.origin !== 'task') return
    this.deps.task?.current?.turnLimit(record.id, stepLimit(record))
  }
}
