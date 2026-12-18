// Reading and matching the values of an agent's options.

import { canonicalClaudeModel } from '@shared/agents'
import { harnessOf, type AgentId, type ConfigOption } from '@shared/thread'
import { MODE_OPTION as AGY_MODE_OPTION } from '../acp/agy-plan'
import { GROK_MODE_OPTION } from '../acp/grok-access'
import { OMP_MODE_OPTION } from '../acp/omp-access'
import {
  isValueOf,
  resolveModelChoiceValue,
  resolveStartOption,
} from '../agent-config/agent-options'
import {
  DEFAULT_EFFORT as CLAUDE_DEFAULT_EFFORT,
  DEFAULT_MODEL as CLAUDE_DEFAULT_MODEL,
  OPTION_IDS as CLAUDE_OPTION_IDS,
} from '../claude/config'
import { MODE_ID as CODEX_MODE_ID } from '../codex/config'
import type { CommandNeeds } from '../commands/format'
import { CONFIG as DSH_CONFIG } from '../dsh/options'
import { CONFIG as PI_CONFIG } from '../pi/options'
import type { FoundRole } from '../roles/service'
import type { SessionRole } from '../storage'

/**
 * Claude Code takes its effort from the command line it resumes with, not from the session, so a
 * resumed session's effort and model go out again even when they look unchanged. A default needs
 * nothing: it is what that command line resolves to.
 */
export function resentOnResume(
  agentId: AgentId,
  values: Record<string, string | boolean>,
): ReadonlySet<string> | undefined {
  if (harnessOf(agentId) !== 'claude-code') return undefined
  const { model, effort } = CLAUDE_OPTION_IDS
  const resent = new Set<string>()
  if (values[model] !== undefined && values[model] !== CLAUDE_DEFAULT_MODEL) resent.add(model)
  if (values[effort] !== undefined && values[effort] !== CLAUDE_DEFAULT_EFFORT) resent.add(effort)
  return resent
}

export function agentValues(config: readonly ConfigOption[]): Record<string, string | boolean> {
  return Object.fromEntries(config.map((option) => [option.id, option.value]))
}

/**
 * Reconciles saved model option values in `values` against a freshly opened `offered` config:
 * - maps aliases <-> full model ids via `resolveModelChoiceValue` and the saved choice's
 *   `shownAs`/`modelId` metadata when the agent renamed or changed choice ids across processes;
 * - preserves the concrete model when a Claude session previously ran on `default` (pointing to
 *   e.g. `claude-fable-5-2`) and the reopened session's `default` now resolves to another model.
 */
export function resolveRestoredModelValues(
  sourceConfig: readonly ConfigOption[],
  offeredConfig: readonly ConfigOption[],
  values: Record<string, string | boolean>,
): void {
  for (const ownModel of sourceConfig) {
    if (ownModel.category !== 'model' || ownModel.type !== 'select') continue
    const wanted = values[ownModel.id]
    if (typeof wanted !== 'string') continue
    const offeredModel = offeredConfig.find(
      (option) => option.id === ownModel.id && option.type === 'select',
    )
    if (!offeredModel?.choices?.length) continue
    const ownChoice = ownModel.choices?.find((choice) => choice.value === wanted)
    if (wanted.toLowerCase() === CLAUDE_DEFAULT_MODEL) {
      const ownConcrete =
        ownChoice?.modelId ??
        (ownChoice?.shownAs && ownChoice.shownAs.toLowerCase() !== CLAUDE_DEFAULT_MODEL
          ? ownChoice.shownAs
          : undefined)
      const offeredDefault = offeredModel.choices.find(
        (choice) => choice.value.toLowerCase() === CLAUDE_DEFAULT_MODEL,
      )
      const offeredConcrete =
        offeredDefault?.modelId ??
        (offeredDefault?.shownAs && offeredDefault.shownAs.toLowerCase() !== CLAUDE_DEFAULT_MODEL
          ? offeredDefault.shownAs
          : undefined)
      if (
        ownConcrete &&
        offeredConcrete &&
        canonicalClaudeModel(ownConcrete) !== canonicalClaudeModel(offeredConcrete)
      ) {
        const mapped =
          (ownChoice?.shownAs && ownChoice.shownAs.toLowerCase() !== CLAUDE_DEFAULT_MODEL
            ? resolveModelChoiceValue(offeredModel, ownChoice.shownAs)
            : null) ?? resolveModelChoiceValue(offeredModel, ownConcrete)
        if (mapped !== null) values[ownModel.id] = mapped
      }
      continue
    }
    if (isValueOf(offeredModel, wanted)) continue
    const mapped =
      resolveModelChoiceValue(offeredModel, wanted) ??
      (ownChoice?.shownAs && ownChoice.shownAs.toLowerCase() !== CLAUDE_DEFAULT_MODEL
        ? resolveModelChoiceValue(offeredModel, ownChoice.shownAs)
        : null) ??
      (ownChoice?.modelId ? resolveModelChoiceValue(offeredModel, ownChoice.modelId) : null)
    if (mapped !== null) values[ownModel.id] = mapped
  }
}

/** True when `config` only holds a synthetic Claude ultracode fallback added to an empty thread. */
export function isSyntheticOnlyConfig(config: readonly ConfigOption[]): boolean {
  return config.length > 0 && config.every((option) => option.id === CLAUDE_OPTION_IDS.ultracode)
}

/** `config` with each option in `values` at that value when the option takes it. */
export function chosenConfig(
  config: readonly ConfigOption[],
  values: Record<string, string | boolean>,
): ConfigOption[] {
  const byId = new Map<string, string | boolean>()
  for (const [id, raw] of Object.entries(values)) {
    const resolved = resolveStartOption(config, id, raw)
    if (resolved && isValueOf(resolved.option, resolved.value)) {
      byId.set(resolved.option.id, resolved.value)
    }
  }
  return config.map((option) => {
    const value = byId.get(option.id)
    return value !== undefined ? { ...option, value } : option
  })
}

/** What a command and a role each added, as one list; null when neither added any. */
export function joinNeeds(a: CommandNeeds | null | undefined, b: CommandNeeds | null | undefined) {
  const skills = [...new Set([...(a?.skills ?? []), ...(b?.skills ?? [])])]
  const mcp = [...new Set([...(a?.mcp ?? []), ...(b?.mcp ?? [])])]
  return skills.length + mcp.length > 0 ? { skills, mcp } : null
}

export function sessionRole(role: FoundRole): SessionRole {
  return { name: role.ref, title: role.title, instructions: role.instructions }
}

/** Kettu's guide, marked as such, then its memory, role, multi-directory workspace, and Bot context blocks; null when none. */
export function kettuAhead(
  guide: string | null,
  memory: string | null,
  role: string | null = null,
  workspace: string | null = null,
  botContext: string | null = null,
): string | null {
  const parts = [
    guide ? `<kettu-guide>\n${guide}\n</kettu-guide>` : null,
    memory,
    role,
    workspace,
    botContext,
  ].filter((part): part is string => part !== null)
  return parts.length > 0 ? parts.join('\n\n') : null
}

/** The id of the permission mode option of a Claude Code or Codex agent; null for any other. */
export function modeOptionId(agentId: AgentId): string | null {
  switch (harnessOf(agentId)) {
    case 'claude-code':
      return CLAUDE_OPTION_IDS.mode
    case 'codex':
      return CODEX_MODE_ID
    case 'deepseek':
      return DSH_CONFIG.mode
    case 'antigravity':
      return AGY_MODE_OPTION
    case 'grok':
      return GROK_MODE_OPTION
    case 'pi':
      return PI_CONFIG.mode
    case 'omp':
      return OMP_MODE_OPTION
    default:
      return null
  }
}
