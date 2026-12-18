// Workflows and the tasks that run them.

import { isWorkflowPermissionMode, type WorkflowPermissionMode } from '@shared/permission-modes'
import type { Platform } from '@shared/platform'
import {
  MAX_WORKFLOW_DURATION_MINUTES,
  MAX_WORKFLOW_ROUNDS,
  STEP_INPUT_CHOICE_CHARS,
  TASK_NOTE_CHARS,
  TASK_TEXT_CHARS,
  TASK_TITLE_CHARS,
} from '@shared/workflow'
import { invalidParams } from '../errors'
import {
  WORKFLOW_HASH,
  answerSuggestion,
  autoModelPoolOf,
  fields,
  flag,
  none,
  optionalFlag,
  optionalNote,
  optionalPositiveCap,
  optionalStepInputAttachments,
  optionalString,
  sessionId,
  stepId,
  stepPickOf,
  string,
  suggestionId,
  taskId,
  taskStart,
  workflowAddSource,
  workflowId,
  workflowPlan,
  workflowSave,
  workflowSettingsChange,
  type Validators,
} from './shared'

export function workflowsValidators(platform: Platform) {
  return {
    'workflows.list': none,
    'workflows.read': (params) => ({ workflowId: workflowId(fields(params)) }),
    'workflows.add': workflowAddSource,
    'workflows.save': workflowSave,
    'workflows.plan': (params) => workflowPlan(params, platform),
    'workflows.update': (params) => ({ workflowId: workflowId(fields(params)) }),
    'workflows.approve': (params) => {
      const o = fields(params)
      const hash = string(o, 'hash', 64)
      if (!WORKFLOW_HASH.test(hash)) throw invalidParams('hash must be a SHA-256 in hex')
      return { workflowId: workflowId(o), hash }
    },
    'workflows.remove': (params) => ({ workflowId: workflowId(fields(params)) }),
    'workflows.pin': (params) => {
      const o = fields(params)
      return { workflowId: workflowId(o), stepId: stepId(o), pick: stepPickOf(o.pick ?? null) }
    },
    'workflows.setEnabled': (params) => {
      const o = fields(params)
      return { workflowId: workflowId(o), enabled: flag(o, 'enabled') }
    },
    'workflows.settings': none,
    'workflows.setSettings': workflowSettingsChange,
    'workflows.suggestions': (params) => ({ sessionId: sessionId(fields(params)) }),
    'workflows.suggestionFile': (params) => ({ id: suggestionId(fields(params)) }),
    'workflows.answerSuggestion': (params) => answerSuggestion(params, platform),
    'tasks.list': none,
    'tasks.get': (params) => ({ taskId: taskId(fields(params)) }),
    'tasks.sessions': (params) => ({ taskId: taskId(fields(params)) }),
    'tasks.start': (params) => taskStart(params, platform),
    'tasks.review': (params) => {
      const o = fields(params)
      const note = optionalNote(o, 'note', TASK_NOTE_CHARS)
      return {
        taskId: taskId(o),
        roundId: string(o, 'roundId', 64),
        approve: flag(o, 'approve'),
        ...(note === undefined ? {} : { note }),
      }
    },
    'tasks.answer': (params) => {
      const o = fields(params)
      const note = optionalNote(o, 'note', TASK_NOTE_CHARS)
      return {
        taskId: taskId(o),
        roundId: string(o, 'roundId', 64),
        outcome: string(o, 'outcome', 60),
        ...(note === undefined ? {} : { note }),
      }
    },
    'tasks.triggerInput': (params) => {
      const o = fields(params)
      const roundId = optionalString(o, 'roundId', 64)
      const text = optionalNote(o, 'text', TASK_TEXT_CHARS)
      const choice = optionalString(o, 'choice', STEP_INPUT_CHOICE_CHARS)
      const outcome = optionalString(o, 'outcome', 60)
      const attachments = optionalStepInputAttachments(o)
      return {
        taskId: taskId(o),
        stepId: stepId(o),
        ...(roundId === undefined ? {} : { roundId }),
        ...(text === undefined ? {} : { text }),
        ...(choice === undefined ? {} : { choice }),
        ...(outcome === undefined ? {} : { outcome }),
        ...(attachments === undefined ? {} : { attachments }),
      }
    },
    'tasks.completeStep': (params) => {
      const o = fields(params)
      const roundId = optionalString(o, 'roundId', 64)
      const outcome = optionalString(o, 'outcome', 60)
      const note = optionalNote(o, 'note', TASK_NOTE_CHARS)
      return {
        taskId: taskId(o),
        stepId: stepId(o),
        ...(roundId === undefined ? {} : { roundId }),
        ...(outcome === undefined ? {} : { outcome }),
        ...(note === undefined ? {} : { note }),
      }
    },
    'tasks.retriggerStep': (params) => {
      const o = fields(params)
      const text = optionalNote(o, 'text', TASK_TEXT_CHARS)
      const choice = optionalString(o, 'choice', STEP_INPUT_CHOICE_CHARS)
      const outcome = optionalString(o, 'outcome', 60)
      const attachments = optionalStepInputAttachments(o)
      return {
        taskId: taskId(o),
        stepId: stepId(o),
        ...(text === undefined ? {} : { text }),
        ...(choice === undefined ? {} : { choice }),
        ...(outcome === undefined ? {} : { outcome }),
        ...(attachments === undefined ? {} : { attachments }),
      }
    },
    'tasks.retry': (params) => {
      const o = fields(params)
      const note = optionalNote(o, 'note', TASK_NOTE_CHARS)
      return { taskId: taskId(o), stepId: stepId(o), ...(note === undefined ? {} : { note }) }
    },
    'tasks.clearAsking': (params) => {
      const o = fields(params)
      return { taskId: taskId(o), roundId: string(o, 'roundId', 64) }
    },
    'tasks.reopenRound': (params) => {
      const o = fields(params)
      const note = optionalNote(o, 'note', TASK_NOTE_CHARS)
      return {
        taskId: taskId(o),
        roundId: string(o, 'roundId', 64),
        ...(note === undefined ? {} : { note }),
      }
    },
    'tasks.runLocal': (params) => {
      const o = fields(params)
      return { taskId: taskId(o), stepId: stepId(o) }
    },
    'tasks.extendSendBackLimit': (params) => {
      const o = fields(params)
      return { taskId: taskId(o), stepId: stepId(o) }
    },
    'tasks.extendCircuitBreaker': (params) => {
      const o = fields(params)
      const addRounds = optionalPositiveCap(o, 'addRounds', MAX_WORKFLOW_ROUNDS)
      const addDurationMinutes = optionalPositiveCap(
        o,
        'addDurationMinutes',
        MAX_WORKFLOW_DURATION_MINUTES,
      )
      const unlimited = optionalFlag(o, 'unlimited')
      const note = optionalNote(o, 'note', TASK_NOTE_CHARS)
      return {
        taskId: taskId(o),
        ...(addRounds === undefined ? {} : { addRounds }),
        ...(addDurationMinutes === undefined ? {} : { addDurationMinutes }),
        ...(unlimited === undefined ? {} : { unlimited }),
        ...(note === undefined ? {} : { note }),
      }
    },
    'tasks.ignorePlanLimits': (params) => {
      const o = fields(params)
      const step = o.stepId === undefined ? undefined : stepId(o)
      const note = optionalNote(o, 'note', TASK_NOTE_CHARS)
      return {
        taskId: taskId(o),
        ...(step === undefined ? {} : { stepId: step }),
        ...(note === undefined ? {} : { note }),
      }
    },
    'tasks.setAutoPool': (params) => {
      const o = fields(params)
      return { taskId: taskId(o), pool: autoModelPoolOf(o.pool, 'pool') }
    },
    'tasks.allowSharedReview': (params) => {
      const o = fields(params)
      return { taskId: taskId(o), stepId: stepId(o) }
    },
    'tasks.cancel': (params) => ({ taskId: taskId(fields(params)) }),
    'tasks.delete': (params) => ({ taskId: taskId(fields(params)) }),
    'tasks.note': (params) => {
      const o = fields(params)
      return { taskId: taskId(o), text: string(o, 'text', TASK_NOTE_CHARS) }
    },
    'tasks.pin': (params) => {
      const o = fields(params)
      return { taskId: taskId(o), stepId: stepId(o), pick: stepPickOf(o.pick ?? null) }
    },
    'tasks.saveWorkflow': (params) => ({ taskId: taskId(fields(params)) }),
    'tasks.publishWorkflow': (params) => ({ taskId: taskId(fields(params)) }),
    'tasks.update': (params) => {
      const o = fields(params)
      const title = optionalString(o, 'title', TASK_TITLE_CHARS)
      const pinned = optionalFlag(o, 'pinned')
      const archived = optionalFlag(o, 'archived')
      const unread = optionalFlag(o, 'unread')
      let permissionMode: WorkflowPermissionMode | undefined
      if (o.permissionMode !== undefined) {
        if (!isWorkflowPermissionMode(o.permissionMode)) {
          throw invalidParams('permissionMode must be ask, accept-edits, auto or full-access')
        }
        permissionMode = o.permissionMode
      }
      return {
        taskId: taskId(o),
        ...(title === undefined ? {} : { title }),
        ...(pinned === undefined ? {} : { pinned }),
        ...(archived === undefined ? {} : { archived }),
        ...(unread === undefined ? {} : { unread }),
        ...(permissionMode === undefined ? {} : { permissionMode }),
      }
    },
  } satisfies Partial<Validators>
}
