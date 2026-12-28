// The settings tools of Kettu's MCP service: an agent finds Kettu's settings with their values,
// takes the user to a row, changes rows for them, runs what the page does beyond rows (`actions.ts`)
// and reads a secret's value. Full access and Auto apply everything at once and leave a line in the
// thread, with Undo for rows. Below Auto, interactive user sessions (outside read-only or plan mode)
// apply ordinary settings, keys and what model providers need the same way, while read-only or plan
// sessions, delegated/background/external sessions, high-risk security boundary rows and the other
// actions wait for the user's answer in a card. A secret (agents' API keys, plugins' secrets, model providers' keys) is never
// undone: the card, the thread and the results of a write hold only a mask of the value, which
// stays in memory only until the call settles. Its value is read only through a card, in every
// mode. What the user signs in to never changes through them.

import { PRODUCT_NAME } from '@shared/product'
import { createHash } from 'node:crypto'
import type { CallToolResult, Tool } from '@modelcontextprotocol/sdk/types.js'
import { isAgentId, type AgentId } from '@shared/agents'
import { CONTROL_WAIT_MS } from '@shared/control'
import type { SettingFacts, SettingsSnapshot } from '@shared/host-control'
import type { ModeRank } from '@shared/permission-modes'
import type { Platform } from '@shared/platform'
import type { SettingsFile, SettingsPatch } from '@shared/settings'
import { TOOL_CLOSED } from '@shared/plugin-tools'
import { lockedNow } from '@shared/proxy-text'
import type { GateAction, GateDecision } from '../permission-gates'
import {
  asksAlways,
  CATALOG,
  changeable,
  changedRows,
  coerce,
  defaultValue,
  keywordKeys,
  literalWords,
  mergePatches,
  optionsOf,
  optionWords,
  parseToolId,
  platformKey,
  settingsPlace,
  present,
  presentRows,
  rowTarget,
  sameValue,
  toolId,
  type CatalogContext,
  type CatalogEntry,
  type SettingId,
  type SettingScalar,
  type CatalogSection,
} from '@shared/settings-catalog'
import type { ControlChange } from '@shared/control-tree'
import {
  closedSetting,
  NO_WIDER_THAN_AUTO,
  pluginAccess,
  startModeRank,
} from '@shared/settings-plugins'
import type { SettingChangeItem, SettingsChangeOutcome } from '@shared/thread'
import { matchesWords } from '@shared/word-match'
import { checkApiKey } from '../agent-config/api-key'
import { withModelChoices } from '../turns/model-names'
import { maskParams } from './secret-params'
import {
  actionsAt,
  actionsText,
  HIDDEN,
  paramsText,
  SETTING_ACTIONS,
  type ActionHost,
  type SettingAction,
} from './actions'
import type { Caller } from '../artifacts/tools'
import { callingPlugin } from '../session-tools/plugin-caller'
import { widerThanAllowed } from '../sessions/plugin-steering'

export const FIND_SETTINGS = 'find_settings'
export const OPEN_SETTINGS = 'open_settings'
export const CHANGE_SETTINGS = 'change_settings'
export const READ_SECRET = 'read_secret'
export const RUN_SETTINGS_ACTION = 'run_settings_action'
/** Allowed when the agent starts: Kettu's own card is the only ask. */
export const SETTINGS_TOOL_NAMES = [
  FIND_SETTINGS,
  OPEN_SETTINGS,
  CHANGE_SETTINGS,
  RUN_SETTINGS_ACTION,
  READ_SECRET,
]
/** How long a card waits before nothing changes. */
export const SETTINGS_WAIT_MS = 10 * 60_000
/** The rows one call may change. */
export const MAX_CHANGES = 20
/** The rows a search lists in full, with their descriptions and values. */
const MAX_FOUND = 40
const QUERY_CHARS = 200
const ID_CHARS = 200
const VALUE_CHARS = 2048
/** How much of an action's result goes back to the agent. */
const RESULT_CHARS = 40_000
/**
 * The secrets agents may set, clear and, through a card, read. The Cloudflare account is not
 * one: Cloudflare checks it, and an account may need picking, on the page.
 */
const AGENT_SECRETS: ReadonlySet<SettingId> = new Set<SettingId>([
  'agents.api-key',
  'plugins.secret',
  'providers.key',
])
/** A secret shows its last characters on a card only when it is long enough to keep it secret. */
const MASK_MIN_CHARS = 12
const MASK_CHARS = 4

export const SETTINGS_TOOLS: Tool[] = [
  {
    name: FIND_SETTINGS,
    title: "Find Kettu's settings",
    description:
      "Finds rows of Kettu's Settings page by words in any language, matched as the page's own " +
      'search matches them, with each row’s place, name in the user’s language and in English, ' +
      'current value, the values it takes and whether you may change it. Without words it lists ' +
      'every section and its rows. These are the settings of the computer this session runs on. ' +
      'Secrets read only as set or not set; lists give only their count. With changed, it lists ' +
      'only what the user moved away from its default, with the default to set it back to.',
    inputSchema: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          maxLength: QUERY_CHARS,
          description: 'Words to find, such as "dark mode" or "深色"; empty lists every row.',
        },
        changed: {
          type: 'boolean',
          description: 'true lists only the rows that no longer hold their default.',
        },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  },
  {
    name: OPEN_SETTINGS,
    title: 'Open Kettu’s Settings at a row',
    description:
      'Opens Settings at a row in the Kettu window that shows this session, and flashes it, as ' +
      'a search result does: for what only the user can do, such as a sign-in, or when they want ' +
      'to see it. With no desktop window showing this session it ' +
      'opens nothing and says so; then tell the user where the row is.',
    inputSchema: {
      type: 'object',
      properties: {
        id: {
          type: 'string',
          minLength: 1,
          maxLength: ID_CHARS,
          description: 'The row’s id from find_settings, such as appearance.color-mode.',
        },
      },
      required: ['id'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  },
  {
    name: CHANGE_SETTINGS,
    title: "Change Kettu's settings",
    description:
      "Changes one or several rows of Kettu's settings, all of them or none, only when the user " +
      'asked for it. Ordinary settings apply at once in interactive user sessions (outside ' +
      'read-only or plan mode) and the thread shows a line the user can undo; read-only/plan ' +
      'sessions, delegated/background/external sessions, and high-risk security boundary rows ' +
      '(remote access, computer use, passwords, external browser access, default start mode, ' +
      'update download source) wait for the user to answer a card in this session (up to 10 ' +
      'minutes). This call returns within a minute: if it says the user has not answered yet, ' +
      'call it again with the same changes, which shows no second card and returns what became of ' +
      'this one. A value the row does not take is an error that lists the values it does. A ' +
      'secret find_settings says you may set (an agent’s API key, a plugin’s secret, a model ' +
      'provider’s key) takes the secret as one word, or null to clear it: it has no undo, and the ' +
      'thread shows only a mask of it. Full access and Auto apply all of these without a card. ' +
      'Lists, paths and what the page does with a button are run_settings_action’s.',
    inputSchema: {
      type: 'object',
      properties: {
        changes: {
          type: 'array',
          minItems: 1,
          maxItems: MAX_CHANGES,
          items: {
            type: 'object',
            properties: {
              id: { type: 'string', minLength: 1, maxLength: ID_CHARS },
              value: {
                anyOf: [
                  { type: 'boolean' },
                  { type: 'number' },
                  { type: 'string' },
                  { type: 'null' },
                ],
                description:
                  'One of the values find_settings lists for the row: true or false for a ' +
                  'switch, a choice’s value, a whole number or a text; null for a choice’s ' +
                  'default where it has one. For a secret, the secret itself, or null to clear it.',
              },
            },
            required: ['id', 'value'],
            additionalProperties: false,
          },
        },
      },
      required: ['changes'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  },
  {
    name: RUN_SETTINGS_ACTION,
    title: 'Do what Kettu’s Settings page does',
    description:
      'Does for the user what the Settings page does beyond one row: adds, changes, removes and ' +
      'turns on model providers (providers.create takes the API key too), installs, updates and ' +
      'adds agents, picks programs and folders, and manages projects, plugins, workflows, ' +
      'memory, paired devices, relays and SSH servers; settings.read and settings.change reach ' +
      'every other setting and list. Without action it lists every action with its parameters: ' +
      'call it so first. Everything takes effect at once, without a restart. Never edit the ' +
      'app’s own files instead: it does not read them again and writes over them. Act only when ' +
      'the user asked for it. Full access and Auto act without a card, and model providers need ' +
      'none in a session the user started; otherwise the user ' +
      'answers one, and a call that says they have not yet, or that it still works, is made ' +
      'again with the same arguments.',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          maxLength: ID_CHARS,
          description: 'Such as providers.create; without it, every action is listed.',
        },
        params: { type: 'object', description: 'Its parameters, as the list gives them.' },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  },
  {
    name: READ_SECRET,
    title: 'Read a secret of Kettu’s settings',
    description:
      'Gives you the value of a secret of Kettu’s settings that find_settings says you may set ' +
      '(an agent’s API key, a plugin’s secret, a model provider’s key), only when the user asked ' +
      'for it. Every call first asks the user in a card in this session, in every mode, Full ' +
      'access too, and gives the value only when they allow it. Only an interactive session the ' +
      'user started, outside read-only or plan mode, may call it, not a subagent. This call ' +
      'returns within a minute: if it says the user has not answered yet, call it again with the ' +
      'same id, which shows no second card. Use the value only for what the user asked, and do ' +
      'not repeat it in your replies.',
    inputSchema: {
      type: 'object',
      properties: {
        id: {
          type: 'string',
          minLength: 1,
          maxLength: ID_CHARS,
          description: 'The secret’s id from find_settings, such as providers.key:openai.',
        },
      },
      required: ['id'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  },
]

const NAMES = new Set(SETTINGS_TOOL_NAMES)

export function isSettingsToolName(name: string): boolean {
  return NAMES.has(name)
}

type Words = (key: string, params?: Record<string, string | number>) => string

/** What a card asks, as the host adds it to the thread. */
export interface SettingsAsk {
  items: SettingChangeItem[]
  /** It comes through the control tree. */
  control?: ControlChange
}

/** The user's answer to a card, or how it ended without one. */
export type SettingsAnswer = { decision: 'change' } | { decision: 'keep' | 'expired' | 'ended' }

/** What the host knows of itself beyond the settings file, for the catalog and its facts. */
export interface LocalFacts {
  agents: CatalogContext['agents']
  harnesses: CatalogContext['harnesses']
  modes: CatalogContext['modes']
  plugins: CatalogContext['plugins']
  memoryBackends?: CatalogContext['memoryBackends']
  providers?: CatalogContext['providers']
  facts: SettingFacts
}

export interface SettingsToolsDeps {
  platform: Platform
  /** The settings and the owner's facts, from main or the daemon. */
  read(): Promise<SettingsSnapshot>
  /** Applies a patch with the Settings page's checks; throws the owner's reason when refused. */
  apply(patch: SettingsPatch): Promise<SettingsSnapshot>
  /**
   * What the browser of a web page showing the session keeps, after `patch` when given; null when
   * no page shows it. Throws why the page did not take the patch.
   */
  page?(sessionId: string, patch: SettingsPatch | null): Promise<SettingsPatch | null>
  /** Sets a setting a plugin declares, kept in the plugin's own record; throws why it cannot. */
  setPluginSetting(pluginId: string, key: string, value: SettingScalar): Promise<void>
  /**
   * How far the user lets a plugin's sessions with the agent go. It follows the start mode a plugin
   * may change, so without this check a plugin could let itself go further.
   */
  pluginCeiling?(pluginId: string, agentId: AgentId): Promise<ModeRank>
  /** Updates a MemoryService routing setting (`memory.defaultBackend` / `memory.layerOverrides.*`). */
  setMemorySetting?(id: SettingId, value: SettingScalar): Promise<void>
  local(): Promise<LocalFacts>
  /**
   * Whether the session may apply non-sensitive settings directly without a card: an owner-direct
   * user session or personal Bot main chat not in read-only or plan mode.
   */
  directAccess(sessionId: string): boolean
  /**
   * Kettu's shared gate for the session (`gateFor`): `allow` applies every setting directly,
   * including the rows that always ask in Ask mode; `default` keeps the rule above.
   */
  gate?(sessionId: string, action: GateAction): GateDecision
  /** True when the caller is a Bot work session (which cannot present settings confirmation cards). */
  isBotWork?(sessionId: string): boolean
  /**
   * Whether the session may read a secret once the user allows it: a session the user started and
   * talks to, outside read-only or plan mode. Strict permissions do not matter, since it always asks.
   */
  secretAccess?(sessionId: string): boolean
  /** Sets or, with null, clears a secret where Kettu keeps it; throws why it cannot. */
  setSecret?(id: SettingId, item: string, value: string | null): Promise<void>
  /** What the actions of `run_settings_action` reach; none where they do not run. */
  actions?: ActionHost
  /** Keeps a secret an action was given out of logs and threads. */
  hideSecret?(value: string): void
  /** A secret's value where Kettu keeps it; null while it is not set. */
  readSecret?(id: SettingId, item: string): Promise<string | null>
  /** Adds the card to the thread; null for a session Kettu holds no thread for. */
  ask(
    sessionId: string,
    ask: SettingsAsk,
  ): { entryId: string; answer: Promise<SettingsAnswer> } | null
  /** Adds the line of a change made without asking; null for a session without a thread. */
  recorded(sessionId: string, items: SettingChangeItem[]): string | null
  settle(sessionId: string, entryId: string, outcome: SettingsChangeOutcome): void
  /** Opens Settings at the row in a desktop window showing the session; false when none does. */
  open(sessionId: string, target: SettingsTarget): boolean
  /** Words in the user's language, and in English. */
  words: Words
  english: Words
}

/** Where open_settings and View in Settings take the user. */
export interface SettingsTarget {
  section: CatalogSection
  item: string | null
  row: string
  /** A row of the desktop app's own, which a window showing another host's session lacks. */
  desktop: boolean
}

/** A row as the control tree shows it. */
export interface SettingRow {
  id: SettingId
  kind: CatalogEntry['kind']
  name: string
  description?: string
  value: SettingScalar
  options?: { value: SettingScalar; label: string }[]
  min?: number
  max?: number
  nullable?: true
  chars?: number
  /** It opens something up, so every change of it asks. */
  always: boolean
}

/** The owner's settings, and those of the web page showing the session, when one does. */
interface Snapshot extends SettingsSnapshot {
  page: SettingsFile | null
}

/** The file that holds a row: a web page keeps its window's own rows itself. */
function fileOf(entry: CatalogEntry, snapshot: Snapshot): SettingsFile {
  return entry.part === 'desktop' && snapshot.page ? snapshot.page : snapshot.file
}

interface Row {
  id: SettingId
  item: string | null
  entry: CatalogEntry
}

/** What a row is to hold; for a secret, its value, which lives only until the card settles. */
interface Pending {
  row: Row
  to: SettingScalar
  secret?: { value: string | null }
}

/** A card a call opened, which the agent's next call with the same arguments picks up. */
interface CardJob {
  /** A digest of the arguments, so a secret among them is not kept for the next call. */
  key: string
  count: number
  confirmed: boolean
  result: Promise<CallToolResult>
  /** It is read_secret's. */
  read?: true
  /** It is this action's of run_settings_action. */
  action?: string
}

class Refusal extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'Refusal'
  }
}

const SECTION_TITLES: Partial<Record<CatalogSection, string>> = {
  usage: 'usage:settings.title',
}

function sectionTitle(section: CatalogSection): string {
  return SECTION_TITLES[section] ?? `sections.${section}`
}

/**
 * The section a row is in, in `words`: a part gathered into another section is named by that
 * section, and by its own name too when it is a page of its own there.
 */
function sectionWords(section: CatalogSection, words: Words): string {
  if (section === 'marketplace') return words(sectionTitle(section))
  const place = settingsPlace(section, null)
  const shown = words(sectionTitle(place.section))
  return place.item === section ? `${shown} › ${words(sectionTitle(section))}` : shown
}

/**
 * A result whose words go in its structured content too, since an agent that reads the structured
 * content alone, as Claude Code does, would miss what to do next.
 */
function reply(text: string, data: Record<string, unknown>): CallToolResult {
  return { content: [{ type: 'text', text }], structuredContent: { message: text, ...data } }
}

function failed(message: string): CallToolResult {
  return { content: [{ type: 'text', text: message }], isError: true }
}

function fields(input: unknown, allowed: readonly string[]): Record<string, unknown> {
  if (input === undefined) return {}
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    throw new Refusal('The arguments must be an object.')
  }
  const o = input as Record<string, unknown>
  const unknown = Object.keys(o).find((key) => !allowed.includes(key))
  if (unknown !== undefined) throw new Refusal(`Unknown argument ${unknown}.`)
  return o
}

/** A digest of the arguments, which a secret among them cannot be read back from. */
function digest(value: unknown): string {
  return createHash('sha256').update(stable(value)).digest('hex')
}

/** A secret as an agent gives it: one word, or null to clear it. */
function secretValue(value: unknown): { value: string | null } | { error: string } {
  if (value === null) return { value: null }
  const error = {
    error: `takes the secret as one word (no spaces, line breaks or control characters, at most ${VALUE_CHARS} characters), or null to clear it`,
  }
  if (typeof value !== 'string') return error
  const trimmed = value.trim()
  try {
    checkApiKey({ key: trimmed })
  } catch {
    return error
  }
  const control = [...trimmed].some((c) => c.charCodeAt(0) < 0x20 || c.charCodeAt(0) === 0x7f)
  if (trimmed.length > VALUE_CHARS || control) return error
  return { value: trimmed }
}

/** A text with every secret in it masked, for a refusal that may quote what it was given. */
function hide(text: string, secrets: readonly (string | null)[]): string {
  return secrets.reduce<string>((out, secret) => (secret ? out.split(secret).join('…') : out), text)
}

/** A plugin asks nobody, so the rows that keep the user safe are closed to it. */
function isPlugin(caller: Caller): boolean {
  return caller.external?.transport === 'plugin'
}

/** Keys in a fixed order, so two equal objects read the same. */
function stable(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`
  if (typeof value === 'object' && value !== null) {
    const o = value as Record<string, unknown>
    return `{${Object.keys(o)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stable(o[key])}`)
      .join(',')}}`
  }
  return JSON.stringify(value) ?? 'null'
}

export class SettingsTools {
  /** The cards calls opened, by session. */
  private readonly jobs = new Map<string, CardJob[]>()

  constructor(private readonly deps: SettingsToolsDeps) {}

  /** The session's turn ended: a later turn's call with the same changes asks again. */
  turnEnded(sessionId: string): void {
    this.jobs.delete(sessionId)
  }

  /** Serves a call; a refusal becomes a tool error whose text says why. */
  async call(caller: Caller, name: string, input: unknown): Promise<CallToolResult> {
    const deadline = Date.now() + CONTROL_WAIT_MS
    try {
      switch (name) {
        case FIND_SETTINGS:
          return await this.find(caller, input)
        case OPEN_SETTINGS:
          return await this.openRow(caller, input)
        case CHANGE_SETTINGS:
          return await this.change(caller, input, deadline)
        case RUN_SETTINGS_ACTION:
          return await this.runAction(caller, input, deadline)
        case READ_SECRET:
          return await this.readSecret(caller, input, deadline)
        default:
          throw new Error(`Unknown tool ${name}`)
      }
    } catch (error) {
      if (error instanceof Refusal) return failed(error.message)
      throw error
    }
  }

  /** Sets a change's rows back, unless one of them changed again since. */
  async undo(sessionId: string, items: readonly SettingChangeItem[]): Promise<void> {
    const snapshot = await this.read(sessionId)
    const local = await this.deps.local()
    const ctx = this.context(snapshot, local)
    const facts = { ...snapshot.facts, ...local.facts }
    const changes: { row: Row; to: SettingScalar }[] = []
    const plugins: { row: Row; to: SettingScalar }[] = []
    const memoryItems: { row: Row; to: SettingScalar }[] = []
    for (const item of items) {
      if (item.action) throw new Refusal(`${item.place} › ${item.name} has no undo.`)
      const row = this.rowOf(item.id, ctx)
      if (item.secret !== undefined || row?.entry.kind === 'secret') {
        throw new Refusal(
          `${item.place} › ${item.name} is a secret, which has no undo: ${PRODUCT_NAME} never keeps its old value.`,
        )
      }
      if (
        !row ||
        !(row.entry.patch || row.entry.store === 'plugin' || row.entry.store === 'memory')
      ) {
        throw new Refusal(`${item.name} can no longer be undone here.`)
      }
      const now = this.valueOf(row, snapshot, facts) ?? null
      if (!sameValue(now, item.to.value)) {
        throw new StaleUndo(`${item.place} › ${item.name} changed again since.`)
      }
      if (row.entry.store === 'plugin') plugins.push({ row, to: item.from.value })
      else if (row.entry.store === 'memory') memoryItems.push({ row, to: item.from.value })
      else changes.push({ row, to: item.from.value })
    }
    await this.applyAll(sessionId, snapshot, filePatches(changes, snapshot), plugins, memoryItems)
  }

  /** The named rows this host has and agents may change, with their values, for the control tree. */
  async rows(ids: readonly SettingId[]): Promise<SettingRow[]> {
    const snapshot = await this.read(null)
    const local = await this.deps.local()
    const ctx = this.context(snapshot, local)
    const facts = { ...snapshot.facts, ...local.facts }
    return ids.flatMap((id) => {
      const row = this.rowOf(id, ctx)
      if (!row || !changeable(row.entry) || lockedNow(id, snapshot.file, null)) return []
      const { entry } = row
      const options =
        entry.kind === 'choice'
          ? optionsOf(entry, ctx, null).map((option) => ({
              value: option.value,
              label: this.label(option.label, ctx, this.deps.words),
            }))
          : undefined
      const description = this.descriptionOf(row, ctx, this.deps.words)
      return [
        {
          id,
          kind: entry.kind,
          name: `${this.place(row, ctx, this.deps.words)} › ${this.nameOf(row, ctx, this.deps.words)}`,
          ...(description ? { description } : {}),
          value: this.valueOf(row, snapshot, facts) ?? null,
          ...(options ? { options } : {}),
          ...(entry.min !== undefined ? { min: entry.min } : {}),
          ...(entry.max !== undefined ? { max: entry.max } : {}),
          ...(entry.nullable ? { nullable: true } : {}),
          ...(entry.chars !== undefined ? { chars: entry.chars } : {}),
          always: entry.access !== 'change',
        },
      ]
    })
  }

  /** Sets one row with the same checks as `change_settings`; whoever calls it has asked the user. */
  async set(id: SettingId, value: unknown): Promise<void> {
    const snapshot = await this.read(null)
    const ctx = this.context(snapshot, await this.deps.local())
    const row = this.rowOf(id, ctx)
    if (!row || !changeable(row.entry) || lockedNow(id, snapshot.file, null)) {
      throw new Refusal(`${id} cannot be changed here.`)
    }
    const coerced = coerce(row.entry, ctx, null, value)
    if ('error' in coerced) throw new Refusal(`${id} ${coerced.error}.`)
    const taken = row.entry.taken?.(coerced.value, snapshot.file, ctx)
    if (taken) throw new Refusal(`${id}: ${taken}.`)
    await this.applyItems(null, [{ row, to: coerced.value }], snapshot)
  }

  /**
   * Applies what the rows are to hold, to where secrets are kept, the settings file, plugin records,
   * and memory routing.
   */
  private applyItems(
    sessionId: string | null,
    items: readonly Pending[],
    snapshot: Snapshot,
  ): Promise<void> {
    const secrets = items.flatMap(({ row, secret }) =>
      secret ? [{ row, value: secret.value }] : [],
    )
    const settings = items.filter(({ secret }) => !secret)
    const plugins = settings.filter(({ row }) => row.entry.store === 'plugin')
    const memoryItems = settings.filter(({ row }) => row.entry.store === 'memory')
    const changes = settings.filter(
      ({ row }) => row.entry.store !== 'plugin' && row.entry.store !== 'memory',
    )
    return this.applyAll(
      sessionId,
      snapshot,
      filePatches(changes, snapshot),
      plugins,
      memoryItems,
      secrets,
    )
  }

  /** Applies the file's patches, plugin settings, and memory backend routing settings. */
  private async applyAll(
    sessionId: string | null,
    snapshot: Snapshot,
    patches: { row: Row; patch: SettingsPatch }[],
    plugins: { row: Row; to: SettingScalar }[],
    memoryItems: { row: Row; to: SettingScalar }[] = [],
    secrets: { row: Row; value: string | null }[] = [],
  ): Promise<void> {
    // First, since writing a secret's file is what fails most, before the rest has changed.
    for (const { row, value } of secrets) {
      if (!this.deps.setSecret) throw new Refusal('Secrets cannot be set on this host.')
      await this.deps.setSecret(row.id, row.item!, value)
    }
    const own: SettingsPatch[] = []
    const page: SettingsPatch[] = []
    for (const { row, patch } of patches) {
      ;(row.entry.part === 'desktop' && snapshot.page ? page : own).push(patch)
    }
    if (own.length > 0) await this.deps.apply(mergePatches(own))
    if (page.length > 0 && sessionId !== null) {
      const taken = await this.deps.page?.(sessionId, mergePatches(page))
      if (!taken) throw new Error(`No ${PRODUCT_NAME} page shows this session any more.`)
    }
    for (const { row, to } of plugins) {
      const at = row.item!.indexOf(':')
      await this.deps.setPluginSetting(row.item!.slice(0, at), row.item!.slice(at + 1), to)
    }
    for (const { row, to } of memoryItems) {
      if (!this.deps.setMemorySetting) {
        throw new Refusal('Memory backend routing cannot be changed on this host.')
      }
      await this.deps.setMemorySetting(row.id, to)
    }
  }

  private async read(sessionId: string | null): Promise<Snapshot> {
    const snapshot = await this.deps.read()
    // The desktop app keeps its window's own rows in the file it just gave.
    const kept =
      snapshot.desktop || sessionId === null ? null : await this.deps.page?.(sessionId, null)
    if (!kept) return { ...snapshot, page: null }
    const page = { ...snapshot.file } as unknown as Record<string, object>
    for (const [section, values] of Object.entries(kept)) {
      page[section] = { ...page[section], ...values }
    }
    return { ...snapshot, page: page as unknown as SettingsFile }
  }

  /** The catalog's context on this host, from the owner's snapshot and what the host knows. */
  private context(snapshot: Snapshot, local: LocalFacts): CatalogContext {
    return {
      platform: this.deps.platform,
      desktop: snapshot.desktop,
      page: snapshot.page !== null,
      cloud: snapshot.file.cloud.enabled,
      agents: local.agents,
      harnesses: local.harnesses,
      modes: local.modes,
      plugins: local.plugins,
      ...(local.memoryBackends ? { memoryBackends: local.memoryBackends } : {}),
      ...(local.providers ? { providers: local.providers } : {}),
    }
  }

  private rowOf(id: string, ctx: CatalogContext): Row | null {
    const parsed = parseToolId(id)
    if (!parsed) return null
    const entry = CATALOG[parsed.id]
    if (!present(entry, ctx, parsed.item)) return null
    return { id: parsed.id, item: parsed.item, entry }
  }

  /** How far the plugin that calls may let the agent go; the least when nothing says so. */
  private async ceilingOf(caller: Caller, agentId: string | null): Promise<ModeRank> {
    const pluginId = callingPlugin(caller)
    if (pluginId === null || !isAgentId(agentId)) return 1
    return (await this.deps.pluginCeiling?.(pluginId, agentId)) ?? 1
  }

  private async find(caller: Caller, input: unknown): Promise<CallToolResult> {
    const o = fields(input, ['query', 'changed'])
    const query = o.query === undefined || o.query === null ? '' : o.query
    if (typeof query !== 'string' || query.length > QUERY_CHARS) {
      throw new Refusal(`query must be a text of at most ${QUERY_CHARS} characters.`)
    }
    if (o.changed !== undefined && typeof o.changed !== 'boolean') {
      throw new Refusal('changed must be true or false.')
    }
    const snapshot = await this.read(caller.sessionId)
    const local = await this.deps.local()
    const ctx = this.context(snapshot, local)
    const facts = { ...snapshot.facts, ...local.facts }
    const words = query.trim()
    // A row's value is in the page's file or the host's, so each counts for its own rows.
    const changed =
      o.changed === true
        ? new Set(
            presentRows(ctx).flatMap(({ id }) =>
              changedRows(fileOf(CATALOG[id], snapshot)).includes(id) ? [id] : [],
            ),
          )
        : null
    const rows = presentRows(ctx)
      .filter(({ id }) => !changed || changed.has(id))
      .map(({ id, item }) => ({ id, item, entry: CATALOG[id] }))
      .filter((row) => !words || matchesWords(this.searchText(row, ctx), words))
    if (rows.length === 0 && changed && !words) {
      return reply('Every setting that may go back to its default holds it.', { rows: [] })
    }
    if (rows.length === 0) {
      return reply(
        `No setting matches "${words}". Try other words, or call find_settings without a query to list every row.`,
        { rows: [] },
      )
    }
    const full = (words !== '' || changed !== null) && rows.length <= MAX_FOUND
    const plugin = isPlugin(caller)
    const listed = rows.map((row) => this.describe(row, ctx, snapshot, facts, full, plugin))
    const lines: string[] = []
    let section: string | null = null
    for (const row of listed) {
      if (!full && row.section !== section) {
        section = row.section
        lines.push(`## ${row.sectionTitle}`)
      }
      lines.push(row.line)
    }
    const head = changed
      ? `${rows.length} row${rows.length === 1 ? ' no longer holds its' : 's no longer hold their'} default.`
      : words
        ? `${rows.length} row${rows.length === 1 ? '' : 's'} match "${words}".`
        : `Every row of ${PRODUCT_NAME}'s Settings on this computer, by section.`
    return {
      content: [{ type: 'text', text: [head, ...lines].join('\n') }],
      structuredContent: { message: head, rows: listed.map((row) => row.found) },
    }
  }

  /** What search matches a row by: its words in the user's language and in English. */
  private searchText(row: Row, ctx: CatalogContext): string {
    const { entry } = row
    const parts: string[] = []
    for (const words of [this.deps.words, this.deps.english]) {
      parts.push(this.nameOf(row, ctx, words))
      const description = this.descriptionOf(row, ctx, words)
      if (description) parts.push(description)
      for (const key of keywordKeys(entry)) parts.push(words(key))
      parts.push(sectionWords(entry.section, words))
      if (entry.group) parts.push(words(platformKey(entry.group, ctx.platform)))
    }
    const item = this.itemName(row, ctx)
    if (item) parts.push(item)
    return parts.join(' ')
  }

  private itemName(row: Row, ctx: CatalogContext): string | null {
    if (row.item === null) return null
    if (row.entry.item === 'plugin') {
      const id = row.item.slice(0, row.item.indexOf(':'))
      return ctx.plugins.find((plugin) => plugin.id === id)?.title ?? id
    }
    if (row.entry.item === 'provider') {
      return ctx.providers?.find((provider) => provider.id === row.item)?.name ?? row.item
    }
    return (
      (row.entry.item === 'agent'
        ? ctx.agents.find((agent) => agent.id === row.item)?.name
        : ctx.harnesses.find((harness) => harness.id === row.item)?.name) ?? row.item
    )
  }

  /** A row's name: the plugin's own words for its settings, else the catalog's. */
  private nameOf(row: Row, ctx: CatalogContext, words: Words): string {
    return (
      literalWords(row.entry, ctx, row.item)?.name ??
      words(platformKey(row.entry.name, ctx.platform))
    )
  }

  private descriptionOf(row: Row, ctx: CatalogContext, words: Words): string | undefined {
    const literal = literalWords(row.entry, ctx, row.item)
    if (literal) return literal.description
    const { entry } = row
    return entry.description
      ? words(platformKey(entry.description, ctx.platform), entry.params?.(ctx.platform))
      : undefined
  }

  /** Where a row is, its section, the item's page and its group, in `words`. */
  private place(row: Row, ctx: CatalogContext, words: Words): string {
    const parts = [sectionWords(row.entry.section, words)]
    const item = this.itemName(row, ctx)
    if (item) parts.push(item)
    else if (row.entry.group) parts.push(words(platformKey(row.entry.group, ctx.platform)))
    return parts.join(' › ')
  }

  /** The value the row holds now; undefined when the host could not read it. */
  private valueOf(row: Row, snapshot: Snapshot, facts: SettingFacts): SettingScalar | undefined {
    if (row.entry.get) return row.entry.get(fileOf(row.entry, snapshot), row.item)
    const fact = facts[toolId(row.id, row.item)]
    return fact === undefined ? undefined : fact
  }

  /** A value as the page writes it; a secret only as set or not, whatever the value. */
  private valueText(
    row: Row,
    value: SettingScalar | undefined,
    ctx: CatalogContext,
    words: Words,
  ): string {
    const { entry } = row
    if (entry.kind === 'secret') {
      return words(
        value === true || (typeof value === 'string' && value !== '')
          ? 'agentSettings.set'
          : 'agentSettings.notSet',
      )
    }
    if (value === undefined) return ''
    if (entry.kind === 'switch') return words(value ? 'agentSettings.on' : 'agentSettings.off')
    if (entry.kind === 'choice') {
      const option = optionsOf(entry, ctx, row.item).find((o) => sameValue(o.value, value))
      if (option) return this.label(option.label, ctx, words)
    }
    const labelKey = entry.valueLabel?.(value)
    if (labelKey) return words(labelKey)
    if (value === null && entry.kind === 'number' && entry.nullable) {
      return words('agentSettings.unlimited')
    }
    if (value === null || value === '') return words('agentSettings.notSet')
    if (typeof value === 'boolean') return words(value ? 'agentSettings.on' : 'agentSettings.off')
    return String(value)
  }

  /** A secret as a card shows it: whether it is set, and its last characters when it is long. */
  private mask(value: string | null): string {
    const words = this.deps.words
    if (value === null) return words('agentSettings.notSet')
    return value.length >= MASK_MIN_CHARS
      ? words('agentSettings.setEnding', { last: value.slice(-MASK_CHARS) })
      : words('agentSettings.set')
  }

  /**
   * Whether agents may set, clear and read the secret through a card: one of theirs, on a host that
   * keeps it, whose value reads as set or not (an agent that takes no key of Kettu's reads as none).
   */
  private keepsSecret(row: Row, value: SettingScalar | undefined): boolean {
    return (
      row.entry.kind === 'secret' &&
      AGENT_SECRETS.has(row.id) &&
      row.item !== null &&
      this.deps.setSecret !== undefined &&
      this.deps.readSecret !== undefined &&
      typeof value === 'boolean'
    )
  }

  private label(
    label: Parameters<typeof optionWords>[0],
    ctx: CatalogContext,
    words: Words,
  ): string {
    return (
      optionWords(label, ctx.platform) ??
      words('key' in label ? label.key : '', 'key' in label ? label.params : undefined)
    )
  }

  private access(
    row: Row,
    file: SettingsSnapshot['file'],
    value: SettingScalar | undefined,
    plugin: boolean,
  ): { may: 'yes' | 'asks' | 'no'; how: string } {
    const { entry } = row
    // A plugin that calls the tools itself never reaches a secret, not even through a card.
    if (!plugin && this.keepsSecret(row, value)) {
      return {
        may: 'yes',
        how: 'a secret: only whether it is set; when the user asks, you may set it (change_settings with the secret as one word) or clear it (null), which applies directly in interactive sessions outside read-only/plan mode (otherwise it asks in a card) and has no undo; read_secret gives you its value and always asks the user',
      }
    }
    const closed = plugin ? closedSetting(entry) : null
    if (closed) {
      return {
        may: 'no',
        how: `closed to plugins: ${TOOL_CLOSED[closed]}; only the user changes it, on the page`,
      }
    }
    if (plugin && changeable(entry) && !lockedNow(row.id, file, row.item)) {
      const limit = pluginAccess(entry)
      const only = typeof limit === 'object' ? `, to ${limit.only}` : ''
      return { may: 'yes', how: `a plugin may change it${only}; it applies at once` }
    }
    if (changeable(entry) && !lockedNow(row.id, file, row.item)) {
      if (entry.access === 'raise') {
        return {
          may: 'yes',
          how: 'you may change it when the user asks; raising it asks the user in a card outside Full access and Auto, and lowering it applies directly with inline Undo in interactive sessions outside read-only/plan mode',
        }
      }
      return entry.access === 'ask'
        ? {
            may: 'asks',
            how: 'you may change it when the user asks; it applies at once in Full access and Auto, and asks the user in a card otherwise',
          }
        : {
            may: 'yes',
            how: 'you may change it when the user asks; it applies directly with inline Undo in interactive sessions outside read-only/plan mode (otherwise it asks in a card)',
          }
    }
    const actions = plugin ? [] : actionsAt(row.id)
    const through =
      actions.length > 0
        ? `run_settings_action does it for the user: ${actions.join(', ')}`
        : 'open_settings takes the user there'
    switch (entry.kind) {
      case 'secret':
        if (row.id === 'sharing.cloudflare') {
          return {
            may: 'no',
            how: 'a sign-in the user connects on the page, where Cloudflare checks it and an account may need picking; open_settings takes them there',
          }
        }
        if (row.id === 'agents.api-key' && value === null) {
          return {
            may: 'no',
            how: `this agent takes no API key that ${PRODUCT_NAME} keeps; the user signs it in on its page, open_settings takes them there`,
          }
        }
        return {
          may: 'no',
          how: 'a secret: only whether it is set; the user sets it on the page, open_settings takes them there',
        }
      case 'path':
        return {
          may: 'no',
          how: `a path, not a value of change_settings; ${through}`,
        }
      case 'action':
        return {
          may: 'no',
          how: `an action, not a value; ${through}`,
        }
      case 'list':
        return { may: 'no', how: `a list: only its count here; ${through}` }
      default:
        return lockedNow(row.id, file, row.item)
          ? {
              may: 'no',
              how: 'it holds a password, so replace it whole with run_settings_action (settings.change)',
            }
          : {
              may: 'no',
              how: `not a value of change_settings; ${through}`,
            }
    }
  }

  private describe(
    row: Row,
    ctx: CatalogContext,
    snapshot: Snapshot,
    facts: SettingFacts,
    full: boolean,
    plugin: boolean,
  ) {
    const { entry } = row
    const id = toolId(row.id, row.item)
    const t = this.deps.words
    const en = this.deps.english
    const name = this.nameOf(row, ctx, t)
    const english = this.nameOf(row, ctx, en)
    const place = this.place(row, ctx, t)
    const value = this.valueOf(row, snapshot, facts)
    const text = this.valueText(row, value, ctx, t)
    const access = this.access(row, snapshot.file, value, plugin)
    const limit = plugin ? pluginAccess(entry) : 'open'
    const initial = defaultValue(row.id)
    const takes =
      access.may === 'no'
        ? undefined
        : entry.kind === 'choice'
          ? optionsOf(entry, ctx, row.item)
              .filter((o) => typeof limit !== 'object' || limit.allows(o.value, ctx, row.item))
              .map((o) => ({
                value: o.value,
                label: this.label(o.label, ctx, t),
              }))
          : entry.kind === 'switch'
            ? [
                { value: true, label: t('agentSettings.on') },
                { value: false, label: t('agentSettings.off') },
              ]
            : undefined
    const own = entry.own?.(ctx, row.item)
    const description = full ? this.descriptionOf(row, ctx, t) : undefined
    // A secret's value, whatever the owner sent, goes out only as whether it is set.
    const shown = entry.kind === 'secret' ? undefined : value
    const bits = [
      text
        ? `value: ${text}${shown !== undefined && typeof shown !== 'boolean' && String(shown) !== text ? ` (${JSON.stringify(shown)})` : ''}`
        : entry.kind === 'action'
          ? null
          : 'value: not read here',
      takes && takes.length > 0
        ? `takes ${takes.map((o) => `${JSON.stringify(o.value)} (${o.label})`).join(', ')}`
        : own && access.may !== 'no'
          ? `takes ${own.takes}`
          : entry.kind === 'number' && access.may !== 'no'
            ? entry.nullable
              ? `takes a whole number from ${entry.min} to ${entry.max}, or null for unlimited`
              : `takes a whole number from ${entry.min} to ${entry.max}`
            : entry.kind === 'text' && access.may !== 'no'
              ? `takes a text of at most ${entry.chars} characters, "" to clear it`
              : entry.kind === 'secret' && access.may !== 'no'
                ? 'takes the secret as one word, or null to clear it'
                : null,
      initial !== undefined && !sameValue(initial, value ?? null)
        ? `default: ${JSON.stringify(initial)} (${this.valueText(row, initial, ctx, t)})`
        : null,
      access.how,
    ].filter((bit): bit is string => bit !== null)
    const englishPart = english !== name ? ` (${english})` : ''
    const line =
      `- ${id}: ${place} › ${name}${englishPart}` +
      (description ? `\n  ${description}` : '') +
      `\n  ${bits.join('; ')}`
    return {
      line,
      section: entry.section,
      sectionTitle: sectionWords(entry.section, t),
      found: {
        id,
        place,
        name,
        englishName: english,
        ...(description ? { description } : {}),
        ...(shown !== undefined ? { value: shown } : {}),
        ...(text ? { valueText: text } : {}),
        ...(takes ? { values: takes } : {}),
        ...(initial !== undefined ? { default: initial } : {}),
        change: access.may,
        access: access.how,
      },
    }
  }

  private async openRow(caller: Caller, input: unknown): Promise<CallToolResult> {
    const o = fields(input, ['id'])
    if (typeof o.id !== 'string' || o.id.length === 0 || o.id.length > ID_CHARS) {
      throw new Refusal('id must be a row id from find_settings.')
    }
    const snapshot = await this.read(caller.sessionId)
    const local = await this.deps.local()
    const ctx = this.context(snapshot, local)
    const row = this.rowOf(o.id, ctx)
    if (!row)
      throw new Refusal(
        `There is no setting ${o.id} on this computer. Call find_settings for the rows.`,
      )
    const place = `${this.place(row, ctx, this.deps.words)} › ${this.nameOf(row, ctx, this.deps.words)}`
    const target = rowTarget(row.entry, row.item)
    const opened = this.deps.open(caller.sessionId, {
      section: row.entry.section,
      item: target.item,
      row: target.row,
      desktop: row.entry.part === 'desktop' && !snapshot.page,
    })
    // A plugin's settings are on its page in the Marketplace, not in Settings.
    const where = row.entry.section === 'marketplace' ? place : `Settings › ${place}`
    const text = opened
      ? `Opened ${where} in the window that shows this session.`
      : `No ${PRODUCT_NAME} desktop window shows this session now, so nothing opened. Tell the user it is in ${where}.`
    return reply(text, { opened, place })
  }

  private async change(caller: Caller, input: unknown, deadline: number): Promise<CallToolResult> {
    const direct = this.deps.gate?.(caller.sessionId, 'settings.change') === 'allow'
    if (this.deps.isBotWork?.(caller.sessionId) && !direct) {
      throw new Refusal(
        `A Bot work session cannot change ${PRODUCT_NAME} settings or show settings confirmation cards. ` +
          'Report the requested setting change back to the Bot main conversation so it can handle it with the user.',
      )
    }
    const o = fields(input, ['changes'])
    const list = o.changes
    if (!Array.isArray(list) || list.length === 0 || list.length > MAX_CHANGES) {
      throw new Refusal(`changes must list from 1 to ${MAX_CHANGES} rows.`)
    }
    const asked: { id: string; value: unknown }[] = list.map((change, i) => {
      const c = fields(change, ['id', 'value'])
      if (typeof c.id !== 'string' || c.id.length === 0 || c.id.length > ID_CHARS) {
        throw new Refusal(`changes[${i}].id must be a row id from find_settings.`)
      }
      if (!('value' in c)) throw new Refusal(`changes[${i}].value is missing.`)
      if (typeof c.value === 'string' && c.value.length > VALUE_CHARS) {
        throw new Refusal(`changes[${i}].value is too long.`)
      }
      return { id: c.id, value: c.value }
    })
    const key = digest(['change', [...asked].sort((a, b) => a.id.localeCompare(b.id))])
    const waiting = this.jobs.get(caller.sessionId)?.find((job) => job.key === key)
    if (waiting) return this.follow(caller.sessionId, waiting, deadline)

    const snapshot = await this.read(caller.sessionId)
    const local = await this.deps.local()
    const ctx = this.context(snapshot, local)
    const facts = { ...snapshot.facts, ...local.facts }
    const plugin = isPlugin(caller)
    const seen = new Set<string>()
    const items: (Pending & { from: SettingScalar; item: SettingChangeItem })[] = []
    const problems: string[] = []
    const unchanged: string[] = []
    for (const change of asked) {
      const row = this.rowOf(change.id, ctx)
      if (!row) {
        problems.push(
          `${change.id}: there is no such setting on this computer; call find_settings for the rows.`,
        )
        continue
      }
      const id = toolId(row.id, row.item)
      if (seen.has(id)) {
        problems.push(`${id}: named twice.`)
        continue
      }
      seen.add(id)
      const place = this.place(row, ctx, this.deps.words)
      const name = this.nameOf(row, ctx, this.deps.words)
      const current = this.valueOf(row, snapshot, facts)
      if (!plugin && this.keepsSecret(row, current)) {
        const secret = secretValue(change.value)
        if ('error' in secret) {
          problems.push(`${id} (${place} › ${name}) ${secret.error}.`)
          continue
        }
        const was = current === true
        if (secret.value === null && !was) {
          unchanged.push(`${place} › ${name}`)
          continue
        }
        // Whether it is set and a mask go into the card; the value stays here until it settles.
        items.push({
          row,
          from: was,
          to: secret.value !== null,
          secret: { value: secret.value },
          item: {
            id,
            place: this.place(row, ctx, this.deps.words),
            name,
            from: { value: was, text: this.valueText(row, was, ctx, this.deps.words) },
            to: { value: secret.value !== null, text: this.mask(secret.value) },
            secret: 'write',
            section: row.entry.section,
            ...rowTarget(row.entry, row.item),
          },
        })
        continue
      }
      const access = this.access(row, snapshot.file, current, plugin)
      if (access.may === 'no') {
        problems.push(`${id} (${place} › ${name}): ${access.how}.`)
        continue
      }
      const coerced = coerce(row.entry, ctx, row.item, change.value)
      if ('error' in coerced) {
        problems.push(`${id} (${place} › ${name}) ${coerced.error}.`)
        continue
      }
      const taken = row.entry.taken?.(coerced.value, fileOf(row.entry, snapshot), ctx)
      if (taken) {
        problems.push(`${id} (${place} › ${name}): ${taken}.`)
        continue
      }
      const limit = plugin ? pluginAccess(row.entry) : 'open'
      if (typeof limit === 'object' && !limit.allows(coerced.value, ctx, row.item)) {
        problems.push(
          `${id} (${place} › ${name}): a plugin may set only ${limit.only}, since ` +
            `${TOOL_CLOSED.trust}; ${JSON.stringify(coerced.value)} is not known to be one.`,
        )
        continue
      }
      if (limit === NO_WIDER_THAN_AUTO) {
        const ceiling = await this.ceilingOf(caller, row.item)
        const rank = startModeRank(coerced.value, ctx, row.item)
        if (rank === null || rank > ceiling) {
          problems.push(
            `${id} (${place} › ${name}): ${widerThanAllowed(ceiling, String(coerced.value))}`,
          )
          continue
        }
      }
      const from = current ?? null
      if (sameValue(from, coerced.value)) {
        unchanged.push(`${place} › ${name}`)
        continue
      }
      const warning =
        asksAlways(row.entry, from, coerced.value) && row.entry.warning
          ? this.deps.words(row.entry.warning)
          : undefined
      items.push({
        row,
        from,
        to: coerced.value,
        item: {
          id,
          place: this.place(row, ctx, this.deps.words),
          name,
          from: { value: from, text: this.valueText(row, from, ctx, this.deps.words) },
          to: {
            value: coerced.value,
            text: this.valueText(row, coerced.value, ctx, this.deps.words),
          },
          ...(warning ? { warning } : {}),
          section: row.entry.section,
          ...rowTarget(row.entry, row.item),
        },
      })
    }
    if (problems.length > 0) {
      throw new Refusal(['Nothing was changed:', ...problems].join('\n'))
    }
    if (items.length === 0) {
      return reply(
        `Nothing to change: ${unchanged.join(', ')} already ${unchanged.length === 1 ? 'has' : 'have'} that value.`,
        { changed: false },
      )
    }
    const already = unchanged.length > 0 ? ` ${unchanged.join(', ')} already had that value.` : ''
    // Setting a key or clearing it is an ordinary change; only reading one always asks.
    const askAlways = items.some(
      ({ row, from, to, secret }) => secret === undefined && asksAlways(row.entry, from, to),
    )
    if (direct || (this.deps.directAccess(caller.sessionId) && !askAlways)) {
      try {
        await this.applyItems(caller.sessionId, items, snapshot)
      } catch (error) {
        throw new Refusal(`Nothing was changed: ${(error as Error).message}`)
      }
      const line = this.deps.recorded(
        caller.sessionId,
        items.map(({ item }) => item),
      )
      return changedResult(
        items.map(({ item }) => item),
        false,
        already,
        line !== null,
      )
    }
    const card = this.deps.ask(caller.sessionId, { items: items.map(({ item }) => item) })
    if (!card) throw new Refusal('This session is not open, so it shows no card.')
    const job: CardJob = { key, count: items.length, confirmed: false, result: null! }
    job.result = card.answer.then((answer) => {
      job.confirmed = answer.decision === 'change'
      return this.answered(caller.sessionId, card.entryId, items, answer, already)
    })
    job.result.catch(() => {})
    this.jobs.set(caller.sessionId, [...(this.jobs.get(caller.sessionId) ?? []), job])
    return this.follow(caller.sessionId, job, deadline)
  }

  /** Applies what the user confirmed to the settings as they are then, or says why not. */
  private async answered(
    sessionId: string,
    entryId: string,
    items: (Pending & { item: SettingChangeItem })[],
    answer: SettingsAnswer,
    already: string,
  ): Promise<CallToolResult> {
    if (answer.decision !== 'change') {
      const text =
        answer.decision === 'keep'
          ? "The user chose Don't change. Nothing changed; do not change these again unless they ask."
          : answer.decision === 'expired'
            ? 'The user did not answer within 10 minutes, so nothing changed.'
            : 'The turn ended before the user answered, so nothing changed.'
      return reply(text, { changed: false })
    }
    try {
      await this.applyItems(sessionId, items, await this.read(sessionId))
    } catch (error) {
      // Kept in the thread, so a secret an error quotes is masked.
      const message = hide(
        (error as Error).message,
        items.map(({ secret }) => secret?.value ?? null),
      )
      this.deps.settle(sessionId, entryId, { kind: 'failed', message })
      throw new Refusal(
        `The user pressed Change, but ${PRODUCT_NAME} could not apply it: ${message}`,
      )
    }
    this.deps.settle(sessionId, entryId, { kind: 'changed' })
    return changedResult(
      items.map(({ item }) => item),
      true,
      already,
    )
  }

  /** Runs an action of the page, or without one lists them all. */
  private async runAction(
    caller: Caller,
    input: unknown,
    deadline: number,
  ): Promise<CallToolResult> {
    const host = this.deps.actions
    if (!host || isPlugin(caller)) {
      throw new Refusal('Settings actions do not run here. open_settings takes the user there.')
    }
    const o = fields(input, ['action', 'params'])
    if (o.action === undefined || o.action === '') {
      return {
        content: [{ type: 'text', text: `Actions, with their parameters:\n${actionsText()}` }],
      }
    }
    const name = String(o.action)
    if (!Object.hasOwn(SETTING_ACTIONS, name)) {
      throw new Refusal(
        `There is no action ${name}. Call run_settings_action without action for all of them.`,
      )
    }
    const action = SETTING_ACTIONS[name]!
    const params = fields(o.params ?? undefined, Object.keys((o.params ?? {}) as object))
    if (JSON.stringify(params).includes(HIDDEN)) {
      throw new Refusal(`${HIDDEN} stands for a secret you may not read: leave that field out.`)
    }
    maskParams(params, HIDDEN, (secret) => this.deps.hideSecret?.(secret))
    if (action.reads) return this.acted(host, name, action, params)

    const allowed = this.deps.gate?.(caller.sessionId, 'settings.change') === 'allow'
    const direct = allowed || (action.direct === true && this.deps.directAccess(caller.sessionId))
    if (this.deps.isBotWork?.(caller.sessionId) && !allowed) {
      throw new Refusal(
        `A Bot work session cannot change ${PRODUCT_NAME} settings or show settings confirmation cards. ` +
          'Report the requested change back to the Bot main conversation so it can handle it with the user.',
      )
    }
    const key = digest(['action', name, params])
    const waiting = this.jobs.get(caller.sessionId)?.find((job) => job.key === key)
    if (waiting) return this.follow(caller.sessionId, waiting, deadline)

    const item = await this.actionItem(caller, name, action, params)
    const job: CardJob = { key, count: 1, confirmed: false, result: null!, action: name }
    // Nothing brings back what an action erases, so only Full access does that unasked.
    const full = this.deps.gate?.(caller.sessionId, 'settings.erase') === 'allow'
    if (direct && (full || !action.erases)) {
      job.confirmed = true
      job.result = this.acted(host, name, action, params).then((result) => {
        this.deps.recorded(caller.sessionId, [item])
        return result
      })
    } else {
      const card = this.deps.ask(caller.sessionId, { items: [item] })
      if (!card) throw new Refusal('This session is not open, so it shows no card.')
      job.result = card.answer.then(async (answer) => {
        if (answer.decision !== 'change') {
          return this.answered(caller.sessionId, card.entryId, [], answer, '')
        }
        job.confirmed = true
        try {
          const result = await this.acted(host, name, action, params)
          this.deps.settle(caller.sessionId, card.entryId, { kind: 'changed' })
          return result
        } catch (error) {
          this.deps.settle(caller.sessionId, card.entryId, {
            kind: 'failed',
            message: (error as Error).message,
          })
          throw error
        }
      })
    }
    job.result.catch(() => {})
    this.jobs.set(caller.sessionId, [...(this.jobs.get(caller.sessionId) ?? []), job])
    return this.follow(caller.sessionId, job, deadline)
  }

  /** An action's result as the agent gets it, without secrets; a refusal says why it did not run. */
  private async acted(
    host: ActionHost,
    name: string,
    action: SettingAction,
    params: Record<string, unknown>,
  ): Promise<CallToolResult> {
    const given: string[] = []
    maskParams(params, HIDDEN, (secret) => given.push(secret))
    try {
      const result = maskParams(
        await action.run(host, withModelChoices(params, host.model) as Record<string, unknown>),
        HIDDEN,
      )
      const text = JSON.stringify(result ?? null)
      const shown = text.length > RESULT_CHARS ? `${text.slice(0, RESULT_CHARS)}… (cut)` : text
      return {
        content: [{ type: 'text', text: result == null ? `Done: ${name}.` : hide(shown, given) }],
      }
    } catch (error) {
      throw new Refusal(`${name}: ${hide((error as Error).message, given)}`)
    }
  }

  /** An action as its card and its line in the thread show it. */
  private async actionItem(
    caller: Caller,
    name: string,
    action: SettingAction,
    params: Record<string, unknown>,
  ): Promise<SettingChangeItem> {
    const ctx = this.context(await this.read(caller.sessionId), await this.deps.local())
    const row: Row = { id: action.at, item: null, entry: CATALOG[action.at] }
    return {
      id: name,
      place: sectionWords(row.entry.section, this.deps.words),
      name: this.deps.words(`agentSettings.action.${name.replace('.', '-')}`),
      from: { value: null, text: '' },
      to: { value: null, text: paramsText(params, ctx.agents, this.deps.words) },
      action: true,
      section: row.entry.section,
      ...rowTarget(row.entry, null),
      ...(action.erases ? { warning: this.deps.words('agentSettings.warning.erase') } : {}),
    }
  }

  private async readSecret(
    caller: Caller,
    input: unknown,
    deadline: number,
  ): Promise<CallToolResult> {
    if (this.deps.isBotWork?.(caller.sessionId)) {
      throw new Refusal(
        'A Bot work session cannot read secrets or show settings confirmation cards. ' +
          'Report the request back to the Bot main conversation so it can handle it with the user.',
      )
    }
    if (
      caller.external !== undefined ||
      caller.subagent === true ||
      !this.deps.readSecret ||
      this.deps.secretAccess?.(caller.sessionId) !== true
    ) {
      throw new Refusal(
        'Only a session the user started and talks to, outside read-only or plan mode, may read ' +
          'a secret, and not a subagent. Tell the user where it is instead; open_settings takes ' +
          'them there.',
      )
    }
    const o = fields(input, ['id'])
    if (typeof o.id !== 'string' || o.id.length === 0 || o.id.length > ID_CHARS) {
      throw new Refusal('id must be a secret’s id from find_settings.')
    }
    const key = digest(['read', o.id])
    const waiting = this.jobs.get(caller.sessionId)?.find((job) => job.key === key)
    if (waiting) return this.follow(caller.sessionId, waiting, deadline)

    const snapshot = await this.read(caller.sessionId)
    const local = await this.deps.local()
    const ctx = this.context(snapshot, local)
    const facts = { ...snapshot.facts, ...local.facts }
    const row = this.rowOf(o.id, ctx)
    if (!row) {
      throw new Refusal(
        `There is no setting ${o.id} on this computer. Call find_settings for the rows.`,
      )
    }
    const id = toolId(row.id, row.item)
    const words = this.deps.words
    const what = `${this.place(row, ctx, words)} › ${this.nameOf(row, ctx, words)}`
    const set = this.valueOf(row, snapshot, facts)
    if (isPlugin(caller) || !this.keepsSecret(row, set)) {
      throw new Refusal(
        row.entry.kind === 'secret'
          ? `${id} (${what}): ${this.access(row, snapshot.file, set, isPlugin(caller)).how}.`
          : `${id} (${what}) is no secret: find_settings gives its value.`,
      )
    }
    const notSet = reply(`${what} is not set, so there is nothing to read.`, { revealed: false })
    if (set !== true) return notSet
    // Read once for the card's mask only; the value the user allows is read again then.
    const shown = await this.deps.readSecret(row.id, row.item!)
    if (shown === null) return notSet
    const item: SettingChangeItem = {
      id,
      place: this.place(row, ctx, words),
      name: this.nameOf(row, ctx, words),
      from: { value: true, text: this.mask(shown) },
      to: { value: true, text: this.mask(shown) },
      secret: 'read',
      warning: words('agentSettings.warning.readSecret'),
      section: row.entry.section,
      ...rowTarget(row.entry, row.item),
    }
    const card = this.deps.ask(caller.sessionId, { items: [item] })
    if (!card) throw new Refusal('This session is not open, so it shows no card.')
    const job: CardJob = { key, count: 1, confirmed: false, result: null!, read: true }
    job.result = card.answer.then((answer) => {
      job.confirmed = answer.decision === 'change'
      return this.revealed(caller.sessionId, card.entryId, row, what, answer)
    })
    job.result.catch(() => {})
    this.jobs.set(caller.sessionId, [...(this.jobs.get(caller.sessionId) ?? []), job])
    return this.follow(caller.sessionId, job, deadline)
  }

  /** The secret's value once the user allowed it, read as it is then; else what became of the card. */
  private async revealed(
    sessionId: string,
    entryId: string,
    row: Row,
    what: string,
    answer: SettingsAnswer,
  ): Promise<CallToolResult> {
    if (answer.decision !== 'change') {
      const text =
        answer.decision === 'keep'
          ? 'The user chose not to show it, so you were not given its value. Do not ask again unless they do.'
          : answer.decision === 'expired'
            ? 'The user did not answer within 10 minutes, so you were not given its value.'
            : 'The turn ended before the user answered, so you were not given its value.'
      return reply(text, { revealed: false })
    }
    let value: string | null
    try {
      value = await this.deps.readSecret!(row.id, row.item!)
    } catch (error) {
      const message = (error as Error).message
      this.deps.settle(sessionId, entryId, { kind: 'failed', message })
      throw new Refusal(`The user allowed it, but ${PRODUCT_NAME} could not read it: ${message}`)
    }
    if (value === null) {
      const message = `${what} is no longer set.`
      this.deps.settle(sessionId, entryId, { kind: 'failed', message })
      return reply(`The user allowed it, but ${message}`, { revealed: false })
    }
    this.deps.settle(sessionId, entryId, { kind: 'changed' })
    return reply(
      `The user allowed you to see ${what}. Its value:\n${value}\n` +
        'Use it only for what the user asked, and do not repeat it in your replies.',
      { revealed: true, id: toolId(row.id, row.item), value },
    )
  }

  /** The card's outcome once it has one, or by the deadline that the user has not answered yet. */
  private async follow(sessionId: string, job: CardJob, deadline: number): Promise<CallToolResult> {
    let timer: ReturnType<typeof setTimeout> | undefined
    const late = new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), Math.max(0, deadline - Date.now()))
    })
    try {
      const result = await Promise.race([job.result, late])
      if (result === null) return stillWaiting(job)
      this.done(sessionId, job)
      return result
    } catch (error) {
      this.done(sessionId, job)
      if (error instanceof Refusal) return failed(error.message)
      throw error
    } finally {
      clearTimeout(timer)
    }
  }

  private done(sessionId: string, job: CardJob): void {
    const left = (this.jobs.get(sessionId) ?? []).filter((other) => other !== job)
    if (left.length > 0) this.jobs.set(sessionId, left)
    else this.jobs.delete(sessionId)
  }
}

/**
 * The patches that set `changes` in order, each made from the settings the ones before it leave,
 * since rows of one list each patch the whole list.
 */
function filePatches(
  changes: readonly { row: Row; to: SettingScalar }[],
  snapshot: Snapshot,
): { row: Row; patch: SettingsPatch }[] {
  let current = snapshot
  return changes.map(({ row, to }) => {
    const file = fileOf(row.entry, current)
    const patch = row.entry.patch!(to, file, row.item)
    const next = mergePatches([file as unknown as SettingsPatch, patch]) as unknown as SettingsFile
    current = file === current.page ? { ...current, page: next } : { ...current, file: next }
    return { row, patch }
  })
}

/** An undo refused because a row changed again since: its line no longer offers it. */
export class StaleUndo extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'StaleUndo'
  }
}

function changedResult(
  items: SettingChangeItem[],
  asked: boolean,
  already: string,
  /** The thread shows the change; a caller without a session has none. */
  inThread = true,
): CallToolResult {
  const lines = items.map(
    (item) => `${item.place} › ${item.name}: ${item.from.text} → ${item.to.text}`,
  )
  const secrets = items.some((item) => item.secret !== undefined)
  const text =
    `${asked ? 'The user pressed Change. ' : ''}Changed ${lines.join('; ')}.${already} ` +
    `It takes effect at once${
      secrets
        ? '; a secret’s change has no undo'
        : inThread
          ? '; the thread shows a line the user can undo'
          : ''
    }.`
  return reply(text, { changed: true, rows: items.map((item) => item.id) })
}

function stillWaiting(job: CardJob): CallToolResult {
  if (job.action !== undefined) {
    const text = job.confirmed
      ? `${job.action} is still running. Call run_settings_action again with the same arguments for the outcome.`
      : `The user has not answered the card for ${job.action} yet, and nothing changed. Call run_settings_action again with the same arguments to keep waiting on the same card; it shows no second one.`
    return reply(text, { waiting: true, confirmed: job.confirmed })
  }
  const rows = `${job.count} setting${job.count === 1 ? '' : 's'}`
  const text = job.read
    ? job.confirmed
      ? `The user allowed it and ${PRODUCT_NAME} is reading it. Call read_secret again with the same id for its value.`
      : 'The user has not answered the card to show you the secret yet. Call read_secret again with the same id to keep waiting on the same card; it shows no second one.'
    : job.confirmed
      ? `The user pressed Change and ${PRODUCT_NAME} is applying it. Call change_settings again with the same changes for the outcome.`
      : `The user has not answered the card to change ${rows} yet, and nothing changed. Call change_settings again with the same changes to keep waiting on the same card; it shows no second one.`
  return reply(text, { waiting: true, confirmed: job.confirmed })
}
