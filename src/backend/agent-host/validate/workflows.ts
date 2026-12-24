// Workflows and the tasks that run them.

import { type HostParams } from '@shared/agent-host'
import { isWorkflowPermissionMode, type WorkflowPermissionMode } from '@shared/permission-modes'
import type { Platform } from '@shared/platform'
import {
  AUTO_MODEL_ID_CHARS,
  MAX_AUTO_MODEL_POOL,
  MAX_STEP_INPUT_ATTACHMENTS,
  MAX_WORKFLOW_DURATION_MINUTES,
  MAX_WORKFLOW_ROUNDS,
  MAX_WORKFLOW_STEPS,
  PICK_REASON_CHARS,
  STEP_INPUT_CHOICE_CHARS,
  WORKFLOW_FILE_BYTES,
  WORKFLOW_ID_CHARS,
  TASK_NOTE_CHARS,
  TASK_TEXT_CHARS,
  TASK_TITLE_CHARS,
  isPace,
  isStepInputAttachment,
  isStepPick,
  normalizeAutoModelPool,
  type AutoModelCandidate,
  type StepInputAttachment,
  type StepPick,
  type TaskStepModelPolicy,
  type TaskWorktreeChoice,
} from '@shared/workflow'
import { isAgentId, type AgentId } from '@shared/thread'
import { invalidParams } from '../errors'
import { t } from '../i18n'
import { TASK_ID } from '../workflow/model'
import { checkWorktreeBranch } from '../worktrees/names'
import {
  URL_CHARS,
  absolutePath,
  agentId,
  baseRef,
  configValues,
  fields,
  flag,
  none,
  optionalFlag,
  optionalLanguageTag,
  optionalString,
  repositoryPaths,
  sessionId,
  string,
  type Fields,
  type Validators,
} from './shared'

/** Task workspace choice: `false` runs in the project folder; an object creates a new worktree. */
function taskWorktreeRequest(value: unknown, platform: Platform): TaskWorktreeChoice {
  if (value === false) return false
  const o = fields(value)
  const base = o.base === undefined ? undefined : baseRef(o, 'base')
  const branch = o.branch === undefined ? undefined : checkWorktreeBranch(string(o, 'branch', 100))
  const repositories =
    o.repositories === undefined ? undefined : repositoryPaths(o, 'repositories', platform, false)
  return {
    ...(base === undefined ? {} : { base }),
    ...(branch === undefined ? {} : { branch }),
    ...(repositories === undefined ? {} : { repositories }),
  }
}

const WORKFLOW_ID = /^[a-z0-9][a-z0-9-]{0,63}$/
const WORKFLOW_HASH = /^[0-9a-f]{64}$/

function workflowId(o: Fields): string {
  const value = string(o, 'workflowId', WORKFLOW_ID_CHARS)
  if (!WORKFLOW_ID.test(value)) throw invalidParams('workflowId is not a workflow id')
  return value
}

function taskId(o: Fields): string {
  const value = string(o, 'taskId', 20)
  if (!TASK_ID.test(value)) throw invalidParams('taskId is not a task id')
  return value
}

function stepId(o: Fields): string {
  return string(o, 'stepId', 64)
}

function optionalNote(o: Fields, key: string, max: number): string | undefined {
  const value = o[key]
  if (value === undefined) return undefined
  if (typeof value !== 'string') throw invalidParams(`${key} must be a string`)
  if (value.length > max) throw invalidParams(`${key} is longer than ${max} characters`)
  return value
}

function stepPickOf(value: unknown): StepPick | null {
  if (value === null) return null
  if (!isStepPick(value))
    throw invalidParams('pick must name an agent, a model or null and an effort or null')
  const host = typeof value.host === 'string' ? value.host.trim() || null : value.host
  const project = typeof value.project === 'string' ? value.project.trim() || null : value.project
  return {
    agentId: value.agentId,
    model: value.model,
    effort: value.effort,
    ...(value.fast !== undefined ? { fast: value.fast } : {}),
    ...(host !== undefined ? { host } : {}),
    ...(project !== undefined ? { project } : {}),
    ...(value.permissionMode !== undefined ? { permissionMode: value.permissionMode } : {}),
  }
}

function stepPicks(value: unknown): Record<string, StepPick> {
  const o = fields(value)
  const entries = Object.entries(o)
  if (entries.length > MAX_WORKFLOW_STEPS)
    throw invalidParams(`pins holds more than ${MAX_WORKFLOW_STEPS}`)
  const out: Record<string, StepPick> = {}
  for (const [key, pick] of entries) {
    if (key.length > 64) throw invalidParams('A pin names a step id that is too long')
    const checked = stepPickOf(pick)
    if (checked) out[key] = checked
  }
  return out
}

function optionalWorkflowPermissionMode(o: Fields): WorkflowPermissionMode | 'inherit' | undefined {
  const value = o.permissionMode
  if (value === undefined) return undefined
  if (value === 'inherit' || isWorkflowPermissionMode(value)) return value
  throw invalidParams('permissionMode must be inherit, ask, accept-edits, auto or full-access')
}

function autoModelPoolOf(value: unknown, fieldName: string): AutoModelCandidate[] | null {
  if (value === null) return null
  if (!Array.isArray(value)) {
    throw invalidParams(`${fieldName} must be an array of { agentId, model } or null`)
  }
  if (value.length > MAX_AUTO_MODEL_POOL) {
    throw invalidParams(`${fieldName} holds more than ${MAX_AUTO_MODEL_POOL} candidates`)
  }
  const raw: AutoModelCandidate[] = value.map((item) => {
    const entry = fields(item)
    const id = agentId(entry)
    const model = string(entry, 'model', AUTO_MODEL_ID_CHARS).trim()
    if (!model) throw invalidParams(`${fieldName} model must not be empty`)
    return { agentId: id, model }
  })
  return normalizeAutoModelPool(raw) ?? []
}

function optionalTaskStepModelPolicy(o: Fields): TaskStepModelPolicy | undefined {
  const value = o.stepModel
  if (value === undefined) return undefined
  const policy = fields(value)
  if (policy.mode === 'follow') {
    if (policy.pick === undefined || policy.pick === null) return { mode: 'follow' }
    const pick = stepPickOf(policy.pick)
    if (!pick) throw invalidParams('stepModel.pick must name an agent, model and effort')
    if (pick.model !== null && pick.model.trim() === '') {
      throw invalidParams('stepModel.pick.model must not be empty')
    }
    return {
      mode: 'follow',
      pick: {
        ...pick,
        model: pick.model !== null ? pick.model.trim() : null,
        effort: pick.effort !== null ? pick.effort.trim() || null : null,
      },
    }
  }
  if (policy.mode === 'auto') {
    const pool =
      policy.pool === undefined ? undefined : autoModelPoolOf(policy.pool, 'stepModel.pool')
    return pool === undefined ? { mode: 'auto' } : { mode: 'auto', pool }
  }
  if (policy.mode === 'locked') {
    const pick = stepPickOf(policy.pick)
    if (!pick) throw invalidParams('stepModel.pick must name an agent, model and effort')
    if (pick.model !== null && pick.model.trim() === '') {
      throw invalidParams('stepModel.pick.model must not be empty')
    }
    return {
      mode: 'locked',
      pick: {
        ...pick,
        model: pick.model !== null ? pick.model.trim() : null,
        effort: pick.effort !== null ? pick.effort.trim() || null : null,
      },
    }
  }
  throw invalidParams(
    'stepModel must be { mode: "follow", pick? }, { mode: "auto", pool? } or { mode: "locked", pick }',
  )
}

function optionalStepInputAttachments(o: Fields): StepInputAttachment[] | undefined {
  const value = o.attachments
  if (value === undefined) return undefined
  if (!Array.isArray(value)) throw invalidParams('attachments must be a list')
  if (value.length > MAX_STEP_INPUT_ATTACHMENTS) {
    throw invalidParams(`at most ${MAX_STEP_INPUT_ATTACHMENTS} attachments`)
  }
  return value.map((item) => {
    if (!isStepInputAttachment(item)) {
      throw invalidParams('each attachment must have kind ("image" or "file") and non-empty name')
    }
    return {
      kind: item.kind,
      name: item.name.trim(),
      ...(item.path !== undefined ? { path: item.path } : {}),
      ...(item.mimeType !== undefined ? { mimeType: item.mimeType } : {}),
      ...(item.dataUrl !== undefined ? { dataUrl: item.dataUrl } : {}),
    }
  })
}

function optionalCircuitCap(o: Fields, key: string, max: number): number | null | undefined {
  const value = o[key]
  if (value === undefined) return undefined
  if (value === null) return null
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > max) {
    throw invalidParams(`${key} must be an integer between 1 and ${max}, or null`)
  }
  return value
}

function optionalPositiveCap(o: Fields, key: string, max: number): number | undefined {
  const value = o[key]
  if (value === undefined) return undefined
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > max) {
    throw invalidParams(`${key} must be an integer between 1 and ${max}`)
  }
  return value
}

function taskStart(value: unknown, platform: Platform): HostParams<'tasks.start'> {
  const o = fields(value)
  if (o.pace !== undefined && !isPace(o.pace)) {
    throw invalidParams('pace must be quick, balanced or thorough')
  }
  const pace = o.pace
  const title = optionalString(o, 'title', TASK_TITLE_CHARS)
  const paceReason = optionalNote(o, 'paceReason', PICK_REASON_CHARS)
  const from = o.from === undefined ? undefined : { sessionId: sessionId(fields(o.from)) }
  const permissionMode = optionalWorkflowPermissionMode(o)
  const stepModel = optionalTaskStepModelPolicy(o)
  const language = optionalLanguageTag(o)
  const autoAgent = optionalFlag(o, 'autoAgent')
  const ignorePlanLimits = optionalFlag(o, 'ignorePlanLimits')
  const maxRounds = optionalCircuitCap(o, 'maxRounds', MAX_WORKFLOW_ROUNDS)
  const maxDurationMinutes = optionalCircuitCap(
    o,
    'maxDurationMinutes',
    MAX_WORKFLOW_DURATION_MINUTES,
  )
  return {
    projectPath: absolutePath(o, 'projectPath', platform),
    workflowId: workflowId(o),
    text: string(o, 'text', TASK_TEXT_CHARS),
    ...(title === undefined ? {} : { title }),
    ...(pace === undefined ? {} : { pace }),
    ...(paceReason === undefined ? {} : { paceReason }),
    agentId: agentId(o),
    ...(autoAgent === undefined ? {} : { autoAgent }),
    options: configValues(o.options ?? {}),
    ...(permissionMode === undefined ? {} : { permissionMode }),
    ...(stepModel === undefined ? {} : { stepModel }),
    ...(ignorePlanLimits === undefined ? {} : { ignorePlanLimits }),
    ...(maxRounds === undefined ? {} : { maxRounds }),
    ...(maxDurationMinutes === undefined ? {} : { maxDurationMinutes }),
    ...(o.pins === undefined ? {} : { pins: stepPicks(o.pins) }),
    ...(o.stepOverrides === undefined ? {} : { stepOverrides: stepPicks(o.stepOverrides) }),
    ...(o.worktree === undefined ? {} : { worktree: taskWorktreeRequest(o.worktree, platform) }),
    ...(from ? { from } : {}),
    ...(language === undefined ? {} : { language }),
  }
}

const SUGGESTION_ID = /^wfs-[a-z2-7]{12}$/
const SUGGESTION_ANSWERS: ReadonlySet<unknown> = new Set([
  'start',
  'decline',
  'another',
  'reconsider',
  'save',
  'not_save',
  'revoke',
])

function suggestionId(o: Fields): string {
  const id = string(o, 'id', 16)
  if (!SUGGESTION_ID.test(id)) throw invalidParams('id must name a workflow card')
  return id
}

function answerSuggestion(
  value: unknown,
  platform: Platform,
): HostParams<'workflows.answerSuggestion'> {
  const o = fields(value)
  if (!SUGGESTION_ANSWERS.has(o.answer)) {
    throw invalidParams(
      'answer must be start, decline, another, reconsider, save, not_save or revoke',
    )
  }
  const reason = optionalNote(o, 'reason', PICK_REASON_CHARS)
  const permissionMode = optionalWorkflowPermissionMode(o)
  const stepModel = optionalTaskStepModelPolicy(o)
  const maxRounds = optionalCircuitCap(o, 'maxRounds', MAX_WORKFLOW_ROUNDS)
  const maxDurationMinutes = optionalCircuitCap(
    o,
    'maxDurationMinutes',
    MAX_WORKFLOW_DURATION_MINUTES,
  )
  const language = optionalLanguageTag(o)
  return {
    id: suggestionId(o),
    answer: o.answer as HostParams<'workflows.answerSuggestion'>['answer'],
    ...(reason === undefined ? {} : { reason }),
    ...(o.agentId === undefined ? {} : { agentId: agentId(o) }),
    ...(o.options === undefined ? {} : { options: configValues(o.options) }),
    ...(permissionMode === undefined ? {} : { permissionMode }),
    ...(stepModel === undefined ? {} : { stepModel }),
    ...(maxRounds === undefined ? {} : { maxRounds }),
    ...(maxDurationMinutes === undefined ? {} : { maxDurationMinutes }),
    ...(o.worktree === undefined ? {} : { worktree: taskWorktreeRequest(o.worktree, platform) }),
    ...(language === undefined ? {} : { language }),
  }
}

function workflowAddSource(value: unknown): HostParams<'workflows.add'> {
  const o = fields(value)
  if (o.kind === 'url') return { kind: 'url', url: string(o, 'url', URL_CHARS) }
  if (o.kind === 'file') {
    return {
      kind: 'file',
      name: string(o, 'name', 255),
      text: string(o, 'text', WORKFLOW_FILE_BYTES),
    }
  }
  throw invalidParams('kind must be url or file')
}

function workflowSave(value: unknown): HostParams<'workflows.save'> {
  const o = fields(value)
  const approve = optionalFlag(o, 'approve')
  return {
    ...(o.workflowId === undefined ? {} : { workflowId: workflowId(o) }),
    text: string(o, 'text', WORKFLOW_FILE_BYTES),
    ...(approve === undefined ? {} : { approve }),
  }
}

function workflowPlan(value: unknown, platform: Platform): HostParams<'workflows.plan'> {
  const o = fields(value)
  const rawPlanId = optionalString(o, 'planId', 128)
  const planId = rawPlanId?.trim()
  if (rawPlanId !== undefined && !planId) throw invalidParams('planId must not be empty')
  const prompt = string(o, 'prompt', TASK_TEXT_CHARS).trim()
  if (!prompt) throw invalidParams('prompt must not be empty')
  const currentYaml = optionalString(o, 'currentYaml', WORKFLOW_FILE_BYTES)
  const language = optionalLanguageTag(o)
  let history: HostParams<'workflows.plan'>['history']
  if (o.history !== undefined) {
    if (!Array.isArray(o.history)) throw invalidParams('history must be a list')
    if (o.history.length > 16) throw invalidParams('history has too many items')
    history = o.history.map((item) => {
      const h = fields(item)
      if (h.role !== 'user' && h.role !== 'assistant') {
        throw invalidParams('history role must be user or assistant')
      }
      return { role: h.role, text: string(h, 'text', TASK_NOTE_CHARS) }
    })
  }
  let prefs: HostParams<'workflows.plan'>['prefs']
  if (o.prefs !== undefined) {
    const p = fields(o.prefs)
    const addReview = optionalFlag(p, 'addReview')
    const allowParallel = optionalFlag(p, 'allowParallel')
    prefs = {
      ...(addReview === undefined ? {} : { addReview }),
      ...(allowParallel === undefined ? {} : { allowParallel }),
    }
  }
  return {
    ...(planId === undefined ? {} : { planId }),
    prompt,
    ...(currentYaml === undefined ? {} : { currentYaml }),
    ...(history === undefined ? {} : { history }),
    ...(prefs === undefined ? {} : { prefs }),
    ...(language === undefined ? {} : { language }),
    ...(o.projectPath === undefined
      ? {}
      : { projectPath: absolutePath(o, 'projectPath', platform) }),
    ...(o.agentId === undefined ? {} : { agentId: agentId(o) }),
  }
}

function workflowSettingsChange(value: unknown): HostParams<'workflows.setSettings'> {
  const o = fields(value)
  const suggest = optionalFlag(o, 'suggest')
  let autoPick: Partial<Record<AgentId, boolean | null>> | undefined
  if (o.autoPick !== undefined) {
    const entries = Object.entries(fields(o.autoPick))
    if (entries.length > 64) throw invalidParams('autoPick names too many agents')
    autoPick = {}
    for (const [id, allowed] of entries) {
      if (!isAgentId(id)) throw invalidParams(t('agent.unknown', { agent: id }))
      if (allowed !== null && typeof allowed !== 'boolean') {
        throw invalidParams('autoPick values must be true, false or null')
      }
      autoPick[id] = allowed
    }
  }
  const autoModelPool =
    o.autoModelPool === undefined ? undefined : autoModelPoolOf(o.autoModelPool, 'autoModelPool')
  return {
    ...(suggest === undefined ? {} : { suggest }),
    ...(autoPick ? { autoPick } : {}),
    ...(autoModelPool === undefined ? {} : { autoModelPool }),
  }
}

export function workflowsValidators(platform: Platform) {
  return {
    'workflows.list': none,
    'workflows.read': (params) => ({ workflowId: workflowId(fields(params)) }),
    'workflows.add': workflowAddSource,
    'workflows.save': workflowSave,
    'workflows.plan': (params) => workflowPlan(params, platform),
    'workflows.cancelPlan': (params) => {
      const planId = string(fields(params), 'planId', 128).trim()
      if (!planId) throw invalidParams('planId must not be empty')
      return { planId }
    },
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
