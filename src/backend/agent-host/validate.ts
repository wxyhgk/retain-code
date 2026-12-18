// Hand-written guards for every request on the agent host port. A validator returns a fresh
// params object with only the known fields, or throws `invalid_params` before anything runs.
// The validators live in `validate/`, one file per topic; this joins them into one table.

import type { Platform } from '@shared/platform'
import { agentsValidators } from './validate/agents'
import { marketValidators } from './validate/market'
import { asksValidators } from './validate/asks'
import { projectsValidators } from './validate/projects'
import { sessionsValidators } from './validate/sessions'
import { sessionTurnsValidators } from './validate/session-turns'
import { sessionDelegationValidators } from './validate/session-delegation'
import { usageValidators } from './validate/usage'
import { routinesValidators } from './validate/routines'
import { botsValidators } from './validate/bots'
import { pluginsValidators } from './validate/plugins'
import { workflowsValidators } from './validate/workflows'
import { gitValidators } from './validate/git'
import { filesValidators } from './validate/files'
import { artifactsValidators } from './validate/artifacts'
import { appsValidators } from './validate/apps'
import { devicesValidators } from './validate/devices'
import { memoryValidators } from './validate/memory'
import type { Validators } from './validate/shared'

export { attachmentStub, promptContent } from './validate/shared'

export function createValidators(platform: Platform): Validators {
  return {
    ...agentsValidators(platform),
    ...marketValidators(platform),
    ...asksValidators(),
    ...projectsValidators(platform),
    ...sessionsValidators(platform),
    ...sessionTurnsValidators(platform),
    ...sessionDelegationValidators(platform),
    ...usageValidators(platform),
    ...routinesValidators(platform),
    ...botsValidators(platform),
    ...pluginsValidators(platform),
    ...workflowsValidators(platform),
    ...gitValidators(platform),
    ...filesValidators(platform),
    ...artifactsValidators(platform),
    ...appsValidators(platform),
    ...devicesValidators(),
    ...memoryValidators(platform),
  }
}
