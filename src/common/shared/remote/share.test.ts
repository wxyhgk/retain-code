import { describe, expect, it } from 'vitest'
import { guestMayAsk } from '../guest'
import { HOST_METHODS } from '../agent-host'
import { DIRECT_PAIRING_VERSION, type PairingPayload } from './pairing'
import {
  decodeShare,
  encodeShare,
  guestFrame,
  guestPass,
  guestPassHash,
  LEAST_RIGHTS,
  isSharePassword,
  localShareLink,
  newSharePassword,
  normalizeGuestName,
  parseGuestFrame,
  parseGuestRights,
  parsePortGuest,
  parseRefusal,
  refusalFrame,
  shareKey,
} from './share'

const bytes = (length: number, from = 0): Uint8Array =>
  Uint8Array.from({ length }, (_, index) => (from + index) % 256)
const host: PairingPayload = {
  version: DIRECT_PAIRING_VERSION,
  hostKey: bytes(32),
  secret: bytes(32, 100),
  addresses: [{ host: '192.168.1.8', port: 47821 }],
}
const inviteId = bytes(16, 7)

describe('an invitation link', () => {
  it('carries everything in the fragment, and nothing of the password', () => {
    const link = localShareLink(host.addresses[0]!, { inviteId, host })!
    const url = new URL(link)
    expect(url.origin + url.pathname + url.search).toBe('http://192.168.1.8:47821/join')
    expect(decodeShare(url.hash.slice(1))).toEqual({ inviteId, host })
  })

  it('refuses what is no invitation', () => {
    const text = encodeShare({ inviteId, host })
    for (const bad of ['', '.', text.slice(2), text.replace('.', ''), `${text}!`]) {
      expect(decodeShare(bad)).toBeNull()
    }
  })
})

describe('the password', () => {
  it('makes a key only together with the link it goes with', async () => {
    const key = await shareKey('open sesame', inviteId, host.secret)
    expect(key).toHaveLength(32)
    expect(await shareKey(' open sesame ', inviteId, host.secret)).toEqual(key)
    expect(await shareKey('open sesamf', inviteId, host.secret)).not.toEqual(key)
    expect(await shareKey('open sesame', bytes(16, 8), host.secret)).not.toEqual(key)
    expect(await shareKey('open sesame', inviteId, bytes(32, 101))).not.toEqual(key)
  })

  it('has no part in the pass a relay reads, which is of one invitation and its link', () => {
    const pass = guestPass(inviteId, host.secret)
    expect(pass).toMatch(/^[\w-]{43}$/)
    expect(guestPass(inviteId, host.secret)).toBe(pass)
    expect(guestPass(bytes(16, 8), host.secret)).not.toBe(pass)
    expect(guestPass(inviteId, bytes(32, 101))).not.toBe(pass)
    expect(guestPassHash(pass)).not.toBe(pass)
  })

  it('is long enough, and a new one each time', () => {
    expect(isSharePassword('12345')).toBe(false)
    expect(isSharePassword('     1     ')).toBe(false)
    const made = newSharePassword()
    expect(isSharePassword(made)).toBe(true)
    expect(newSharePassword()).not.toBe(made)
  })
})

describe("a guest's first frame", () => {
  it('is told from a device message, and a refusal is read back', () => {
    const message = bytes(96, 3)
    expect(parseGuestFrame(guestFrame(inviteId, message))).toEqual({ inviteId, message })
    expect(parseGuestFrame(message)).toBeNull()
    expect(parseGuestFrame(guestFrame(inviteId, new Uint8Array(0)))).toBeNull()
    expect(parseRefusal(refusalFrame('locked'))).toBe('locked')
    expect(parseRefusal(message)).toBeNull()
  })
})

describe("a guest's name", () => {
  it('stays on one line without marks', () => {
    expect(normalizeGuestName('  Ada \n<b>\u202eL"  ')).toBe('Ada b L')
    expect(normalizeGuestName('\u200b\n')).toBeNull()
    expect(normalizeGuestName('x'.repeat(200))).toHaveLength(40)
  })
})

describe('what a guest may ask', () => {
  const session = { kind: 'session' as const }
  const project = { kind: 'project' as const }
  const none = LEAST_RIGHTS

  it('is a short list, which a method added for windows does not join by itself', () => {
    const all = { rights: { send: true, direct: true, approve: true, take: true }, target: project }
    expect(HOST_METHODS.filter((method) => guestMayAsk(method, all)).sort()).toMatchInlineSnapshot(`
      [
        "agents.list",
        "agents.options",
        "attachments.add",
        "attachments.held",
        "attachments.read",
        "attachments.remove",
        "attachments.update",
        "browser.answerOrigin",
        "computer.answerApp",
        "control.answerAsk",
        "decisions.answer",
        "decisions.undo",
        "devices.answerAccess",
        "discussion.list",
        "discussion.post",
        "discussion.remove",
        "discussion.settle",
        "files.list",
        "files.listFolder",
        "files.read",
        "files.readBytes",
        "files.search",
        "files.stat",
        "files.unwatch",
        "files.watch",
        "git.branches",
        "git.changes",
        "git.commit",
        "git.currentPullRequest",
        "git.fileDiff",
        "git.graph",
        "git.incoming",
        "git.repositories",
        "git.status",
        "git.tools",
        "git.unwatch",
        "guests.held",
        "handoff.drop",
        "handoff.make",
        "handoff.read",
        "media.authorize",
        "permissions.respond",
        "presence.list",
        "presence.report",
        "projects.list",
        "sessions.blob",
        "sessions.cancel",
        "sessions.context",
        "sessions.contextEstimates",
        "sessions.create",
        "sessions.entry",
        "sessions.find",
        "sessions.list",
        "sessions.open",
        "sessions.outline",
        "sessions.outlineTitles",
        "sessions.outputs",
        "sessions.page",
        "sessions.pageWindow",
        "sessions.prompt",
        "sessions.queue",
        "sessions.requests",
        "sessions.snapshot",
        "sessions.summary",
        "sessions.taskLog",
        "sessions.taskOutput",
        "sessions.unwatch",
        "sessions.usages",
        "sessions.watch",
        "surfaces.answerAccess",
        "timers.list",
      ]
    `)
    for (const method of ['toString', '__proto__', '', null, 'guests.release', 'media.read']) {
      expect(guestMayAsk(method, all)).toBe(false)
    }
  })

  it('follows each right and what was shared', () => {
    expect(guestMayAsk('sessions.watch', { rights: none, target: session })).toBe(true)
    expect(guestMayAsk('sessions.prompt', { rights: none, target: session })).toBe(false)
    expect(guestMayAsk('sessions.cancel', { rights: none, target: session })).toBe(false)
    expect(guestMayAsk('permissions.respond', { rights: none, target: session })).toBe(false)
    const sends = { ...LEAST_RIGHTS, send: true }
    expect(guestMayAsk('sessions.prompt', { rights: sends, target: session })).toBe(true)
    expect(guestMayAsk('permissions.respond', { rights: sends, target: session })).toBe(false)
    expect(guestMayAsk('sessions.create', { rights: sends, target: session })).toBe(false)
    expect(guestMayAsk('sessions.create', { rights: sends, target: project })).toBe(true)
  })
})

it('reads rights kept before sending directly was one, which means nothing alone', () => {
  const sends = { send: true, approve: false }
  expect(parseGuestRights(sends)).toEqual({ ...sends, direct: false, take: false })
  const alone = { send: false, direct: true, approve: false }
  expect(parseGuestRights(alone)).toEqual(LEAST_RIGHTS)
})

describe("the identity of a guest's port", () => {
  const guest = {
    id: 'a'.repeat(32),
    name: 'Ada',
    shareId: 'b'.repeat(32),
    target: { kind: 'session', sessionId: 's1' },
    rights: { send: true, direct: false, approve: false, take: false },
    agent: false,
  }
  it('is read whole or not at all', () => {
    expect(parsePortGuest({ ...guest, extra: 1 })).toEqual(guest)
    for (const wrong of [
      { id: 'x' },
      { name: 'Ada\n' },
      { shareId: undefined },
      { target: { kind: 'session' } },
      { target: { kind: 'all' } },
      { rights: { send: 'yes', approve: false } },
      { rights: { send: true, direct: 1, approve: false } },
      { rights: { send: true, approve: false, take: 'yes' } },
      { agent: undefined },
    ]) {
      expect(parsePortGuest({ ...guest, ...wrong })).toBeNull()
    }
  })
})
