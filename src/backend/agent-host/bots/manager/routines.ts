// Routine runs carried out by Bots: prepared, recorded and reported when they end.

import type { AgentId } from '@shared/agents'
import type { BotGrantLevel, BotSessionRef } from '@shared/bots'
import type { PermissionScope, Routine, RoutineRun } from '@shared/routines'
import type { BotParts } from './parts'
import type { RoutineWaitReason } from '@shared/routine-wait'
import type { WorkflowPermissionMode } from '@shared/permission-modes'

export class BotRoutines {
  constructor(private readonly parts: Pick<BotParts, 'routineRuns'>) {}

  /** Synchronously resolves effective agent and model for a Bot-bound routine (used by scheduler). */
  resolveRoutineAgent(
    botId: string,
    routine: Pick<Routine, 'agentId' | 'options' | 'inheritBotAgent'>,
  ): { agentId: AgentId; model: string | null } | null {
    return this.parts.routineRuns.resolveRoutineAgent(botId, routine)
  }

  /** Resolves the Bot's effective grant ceiling for a Routine target (`'full'` for Bot workspace). */
  routineGrantLevel(botId: string, projectPath: string | null): Promise<BotGrantLevel | null> {
    return this.parts.routineRuns.routineGrantLevel(botId, projectPath)
  }

  /** Which of its limits on work keeps the Bot from another Routine run now; null when none does. */
  routineLimit(botId: string): Promise<RoutineWaitReason | null> {
    return this.parts.routineRuns.routineLimit(botId)
  }

  /** Prepares a Routine run assigned to a Bot: enforces pause, guardrails, inheritance & grants. */
  prepareRoutineRun(
    botId: string,
    routine: Routine,
  ): Promise<
    | {
        ok: true
        scope: PermissionScope
        permissionMode: WorkflowPermissionMode | null
        level: BotGrantLevel
        prompt: string
        agentId: AgentId
        options: Record<string, string | boolean>
        model: string | null
        effort: string | null
        worktree: boolean
        workspace: boolean
        workspaceDir?: string
        registerProject: boolean
        timeLimitMinutes: number
        botTimeLimitMinutes: number | null
        bot: BotSessionRef
      }
    | {
        ok: false
        reason: string
        skipReason?: RoutineRun['reason']
        wait?: RoutineWaitReason
      }
  > {
    return this.parts.routineRuns.prepareRoutineRun(botId, routine)
  }

  /** Records a Routine run session inside the Bot ledger so it appears under the Bot subtree. */
  recordRoutineRun(params: {
    botId: string
    routine: Routine
    run: RoutineRun
    sessionId: string
    projectPath: string
    scope: PermissionScope
    level?: BotGrantLevel
    agentId: AgentId
    model?: string | null
    effort?: string | null
    workspace?: boolean
    worktree?: boolean
    branch?: string | null
    /** The Bot reference the run's session carries; its request ID names the ledger row. */
    bot?: BotSessionRef
  }): Promise<void> {
    return this.parts.routineRuns.recordRoutineRun(params)
  }

  /** Updates the Bot ledger when a bound Routine finishes and alerts the owner on failure/timeout. */
  notifyRoutineRunEnded(botId: string, routine: Routine, run: RoutineRun): Promise<void> {
    return this.parts.routineRuns.notifyRoutineRunEnded(botId, routine, run)
  }
}
