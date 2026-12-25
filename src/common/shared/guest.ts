// What a guest of a shared session or project may ask of the host, and which of its events they
// hear. A guest's page is the app itself, so these are the requests the app makes of its own
// host: the ones listed here and no other, each only about what is shared with them.

import type { HostEvent, HostMethod } from './agent-host'
import type { Platform } from './platform'
import type { HostAdminMethod } from './remote/host-admin'
import type { GuestRefusal, GuestRights } from './remote/share'
import type { SettingsFile } from './settings'

/** The version of the messages between the two; both sides are of one app, which serves the page. */
export const GUEST_PROTOCOL = 4

/** The most characters of a message a guest writes. */
export const MAX_GUEST_TEXT = 20_000

/** What each request takes: a right of the guest, and what else has to hold. */
interface Rule {
  right: keyof GuestRights | null
  project?: true
  /** Only for people: a guest's coding agent reads, talks and suggests, and nothing more. */
  person?: true
}

const READ: Rule = { right: null }
const SEND: Rule = { right: 'send' }
const APPROVE: Rule = { right: 'approve', person: true }
const PERSON_SENDS: Rule = { right: 'send', person: true }
const TAKE: Rule = { right: 'take' }

/**
 * Everything a guest may ask of the agent host. A method added for windows or devices is refused
 * until someone decides otherwise here. Left out on purpose: what reaches past the session with
 * the owner's own accounts, as reading a link or a pull request by its address does, and what
 * publishes it, as a snapshot does.
 */
const HOST_RULES = {
  'agents.list': READ,
  'agents.options': READ,
  'projects.list': READ,
  'sessions.list': READ,
  'sessions.summary': READ,
  'sessions.open': READ,
  'sessions.snapshot': READ,
  'sessions.page': READ,
  'sessions.pageWindow': READ,
  'sessions.entry': READ,
  'sessions.requests': READ,
  'sessions.outline': READ,
  // The owner's model writes the titles that are missing.
  'sessions.outlineTitles': { right: null, person: true },
  'sessions.find': READ,
  'sessions.outputs': READ,
  'sessions.watch': READ,
  'sessions.unwatch': READ,
  'sessions.blob': READ,
  'sessions.usages': READ,
  'sessions.context': READ,
  'sessions.contextEstimates': READ,
  'sessions.taskOutput': READ,
  'sessions.taskLog': READ,
  'timers.list': READ,
  'guests.held': READ,
  // Talking reaches only people, so whoever may watch may do it.
  'discussion.list': READ,
  'discussion.post': READ,
  'discussion.settle': { right: null, person: true },
  'discussion.remove': { right: null, person: true },
  'presence.list': READ,
  'presence.report': READ,
  'files.list': READ,
  'files.watch': READ,
  'files.unwatch': READ,
  'files.listFolder': READ,
  'files.stat': READ,
  'files.read': READ,
  'files.readBytes': READ,
  'files.search': READ,
  'media.authorize': READ,
  'git.status': READ,
  'git.repositories': READ,
  'git.unwatch': READ,
  'git.changes': READ,
  'git.fileDiff': READ,
  'git.branches': READ,
  'git.graph': READ,
  'git.commit': READ,
  'git.incoming': READ,
  'git.currentPullRequest': READ,
  'git.tools': READ,
  // Only bytes the guest hands over, and only what they added themselves.
  'attachments.add': PERSON_SENDS,
  'attachments.read': PERSON_SENDS,
  'attachments.update': PERSON_SENDS,
  'attachments.remove': PERSON_SENDS,
  'attachments.held': PERSON_SENDS,
  // Both wait for the owner, who sends the message on or drops it, unless the guest sends directly.
  'sessions.queue': SEND,
  'sessions.prompt': SEND,
  'sessions.create': { right: 'send', project: true, person: true },
  'sessions.cancel': PERSON_SENDS,
  'permissions.respond': APPROVE,
  // The other cards an agent's turn waits on. Those that change the app itself stay the owner's.
  'browser.answerOrigin': APPROVE,
  'computer.answerApp': APPROVE,
  'control.answerAsk': APPROVE,
  'decisions.answer': APPROVE,
  'decisions.undo': APPROVE,
  'devices.answerAccess': APPROVE,
  'surfaces.answerAccess': APPROVE,
  // Kept by the host for them, never written to a place they name.
  'handoff.make': TAKE,
  'handoff.read': TAKE,
  'handoff.drop': TAKE,
} as const satisfies Partial<Record<HostMethod, Rule>>

export type GuestMethod = keyof typeof HOST_RULES

/**
 * Whether a guest may make this request at all. Both the remote host and the agent host ask this
 * for every request; what it is about, the agent host checks besides.
 */
export function guestMayAsk(
  method: unknown,
  guest: { rights: GuestRights; target: { kind: 'session' | 'project' }; agent?: boolean },
): method is GuestMethod {
  if (typeof method !== 'string' || !Object.hasOwn(HOST_RULES, method)) return false
  const { right, project, person }: Rule = HOST_RULES[method as GuestMethod]
  if (person && guest.agent) return false
  if (project && guest.target.kind !== 'project') return false
  return right === null || guest.rights[right] === true
}

/** What a guest may ask of the owner's app besides: how it looks, so their page looks the same. */
const LOOK_METHODS = [
  'guests.look',
  'themes.get',
  'themes.css',
  'themes.components',
  'themes.readTweakCss',
  'themes.asset',
] as const satisfies readonly HostAdminMethod[]

export function isGuestLookMethod(method: unknown): method is (typeof LOOK_METHODS)[number] {
  return LOOK_METHODS.includes(method as (typeof LOOK_METHODS)[number])
}

/** The appearance settings of the owner's app. */
export interface GuestLook {
  appearance: SettingsFile['appearance']
}

/** The events a guest hears, each only when it is about what is shared with them. */
export const GUEST_EVENTS = [
  'session.patches',
  'session.summary',
  'session.removed',
  'projects.changed',
  'agent.status',
  'agent.removed',
  'agent.options',
  'timers.changed',
  'files.changed',
  'git.changed',
  'git.pr',
  'git.tools',
  'guests.held',
  'discussion.note',
  'discussion.removed',
  'presence.changed',
  'handoff.progress',
] as const satisfies readonly HostEvent['type'][]

/** The agent host's word to the remote host that what was shared is gone, which ends the share. */
export interface GuestGone {
  type: 'guest.gone'
}

/** A guest's first message once the channel is up. */
export interface GuestJoin {
  type: 'join'
  protocol: number
  name: string
  /** A coding agent rather than a person's page. */
  agent?: true
}

export interface GuestWelcome {
  type: 'welcome'
  /** The guest's id and their name as the owner sees them, which may differ when it was taken. */
  id: string
  name: string
  rights: GuestRights
  kind: 'session' | 'project'
  host: { platform: Platform; version: string }
}

/** What a guest's page keeps of the welcome, for the app it shows. */
export type GuestSeat = Pick<GuestWelcome, 'id' | 'name' | 'rights' | 'kind'>

/** Why the host ends a guest's connection; after `rights` and `restart` the page comes back. */
export type GuestEnd = 'removed' | 'ended' | 'rights' | 'restart'

export interface GuestClosing {
  type: 'closing'
  reason: GuestEnd
}

/** Why the guest's page shows no session: the host's refusal or end, or no way to reach it. */
export type GuestProblem = GuestRefusal | 'unreachable'

const ENDS: readonly string[] = ['removed', 'ended', 'rights', 'restart']

export function parseGuestClosing(value: unknown): GuestClosing | null {
  if (typeof value !== 'object' || value === null) return null
  const { type, reason } = value as Record<string, unknown>
  return type === 'closing' && ENDS.includes(reason as string)
    ? { type, reason: reason as GuestEnd }
    : null
}
