// The parts the task engine is made of, each owning the state of one topic. A part names the others
// it uses in its constructor and reaches what they all share through `TaskCore`.

import { BranchWorktrees } from '../branch-worktrees'
import { CircuitBreakers } from './breakers'
import { TaskCore } from './core'
import type { TaskEngineDeps } from './deps'
import { TaskFlow } from './flow'
import { TaskLanes } from './lanes'
import { StepLaunch } from './launch'
import { PlanLimits } from './limits'
import { TaskReads } from './reads'
import { RemoteHosts } from './remote-hosts'
import { RemoteRounds } from './remote-rounds'
import { StepReports } from './reports'
import { TaskRestore } from './restore'
import { RoleChecks } from './role-checks'
import { TaskStarts } from './start'
import { StepPicks } from './step-picks'
import { TaskControls } from './task-controls'
import { TaskTitles } from './titles'
import { StepTurns } from './turns'
import { UserSteps } from './user-steps'

export interface TaskParts {
  readonly branches: BranchWorktrees
  readonly breakers: CircuitBreakers
  readonly controls: TaskControls
  readonly flow: TaskFlow
  readonly hosts: RemoteHosts
  readonly lanes: TaskLanes
  readonly launch: StepLaunch
  readonly limits: PlanLimits
  readonly picks: StepPicks
  readonly reads: TaskReads
  readonly remote: RemoteRounds
  readonly reports: StepReports
  readonly restore: TaskRestore
  readonly roles: RoleChecks
  readonly starts: TaskStarts
  readonly steps: UserSteps
  readonly titles: TaskTitles
  readonly turns: StepTurns
}

/** Builds the parts. They hold each other through `parts`, so none may use another while it is built. */
export function createTaskParts(deps: TaskEngineDeps): { core: TaskCore; parts: TaskParts } {
  const parts = {} as { -readonly [K in keyof TaskParts]: TaskParts[K] }
  const core = new TaskCore(deps, parts)
  const built: Omit<TaskParts, 'branches'> = {
    breakers: new CircuitBreakers(deps, core, parts),
    controls: new TaskControls(deps, core, parts),
    flow: new TaskFlow(deps, core, parts),
    hosts: new RemoteHosts(deps, core, parts),
    lanes: new TaskLanes(deps, core, parts),
    launch: new StepLaunch(deps, core, parts),
    limits: new PlanLimits(core, parts),
    picks: new StepPicks(deps, core, parts),
    reads: new TaskReads(core),
    remote: new RemoteRounds(deps, core, parts),
    reports: new StepReports(deps, core, parts),
    roles: new RoleChecks(deps, parts),
    restore: new TaskRestore(deps, core, parts),
    starts: new TaskStarts(deps, core, parts),
    steps: new UserSteps(deps, core, parts),
    titles: new TaskTitles(deps, core),
    turns: new StepTurns(deps, core, parts),
  }
  Object.assign(parts, built)
  // Upstream's own parts take some of what they use as they are built, so they follow, in order.
  parts.branches = new BranchWorktrees({
    worktrees: () => deps.worktrees ?? null,
    tasks: core.tasks,
    locked: (run) => core.locked(run),
    save: (task) => core.save(task),
    log: (level, message) => deps.log(level, message),
  })
  return { core, parts }
}
