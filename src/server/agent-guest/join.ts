// The one step a person does in a terminal: the password goes from the keyboard into a key only
// they can read, never into an argument, the agent's configuration or what this prints.

import { webcrypto } from 'node:crypto'
import type { GuestWelcome } from '@shared/guest'
import { generateKeyPair } from '@shared/remote/noise'
import { hexOf, isSharePassword, normalizeGuestName, shareKey } from '@shared/remote/share'
import { AGENT_NAMES, serverName } from '@shared/share-agent'
import type { Transport } from '@shared/remote/transport'
import type { Questions } from '../../common/node/questions'
import { isSlug, parseLink, SeatFile, type Seat } from './record'
import { Visit, VisitError } from './visit'
import { filled, words } from './words'

const TRIES = 3
const RAW_KEY_BYTES = 32

const NAMES: Readonly<Record<string, string>> = AGENT_NAMES

export interface JoinOptions {
  folder: string
  /** This program's file, and the Node.js that runs it, for a configuration to name. */
  program: string
  node: string
  /** Given ahead, as in a script; asked for otherwise. */
  password: string | undefined
  dial(seat: Seat): () => Promise<Transport>
  questions: Questions
  say(line: string): void
  locale?: string
  delays?: readonly number[]
}

interface Asked {
  link: string
  slug: string
  name: string | undefined
}

function parseArgs(args: readonly string[]): Asked | null {
  let link: string | undefined
  let slug = 'agent'
  let name: string | undefined
  for (let at = 0; at < args.length; at++) {
    const arg = args[at]!
    if (arg === '--as') slug = args[++at] ?? ''
    else if (arg === '--name') name = args[++at]
    else if (arg.startsWith('-') || link !== undefined) return null
    else link = arg
  }
  return link !== undefined && isSlug(slug) ? { link, slug, name } : null
}

async function newKey(): Promise<Pick<Seat, 'key' | 'rawKey'>> {
  const key = await generateKeyPair(true)
  const pkcs8 = new Uint8Array(await webcrypto.subtle.exportKey('pkcs8', key.privateKey))
  return { key, rawKey: pkcs8.slice(-RAW_KEY_BYTES) }
}

/** Joins, and gives the exit code. */
export async function join(args: readonly string[], options: JoinOptions): Promise<number> {
  const { folder, questions, say, dial, delays } = options
  const text = words(options.locale)
  const asked = parseArgs(args)
  if (!asked) {
    say(text.usage)
    return 1
  }
  const invitation = parseLink(asked.link)
  if (!invitation) {
    say(text.badLink)
    return 1
  }
  const file = new SeatFile(folder, asked.slug)

  const enter = async (seat: Seat): Promise<GuestWelcome> => {
    const visit = new Visit({
      seat: () => Promise.resolve(seat),
      dial,
      ended: () => Promise.resolve(),
      program: null,
      ...(delays ? { delays } : {}),
    })
    try {
      return await visit.welcome()
    } finally {
      visit.close()
    }
  }
  const joined = (welcome: GuestWelcome): number => {
    say(filled(text.joined, { name: welcome.name }))
    say(welcome.rights.send ? text.maySend : text.mayRead)
    if (!(asked.slug in NAMES)) {
      const id = serverName(invitation.payload.inviteId)
      const server = { command: options.node, args: [options.program, 'serve', asked.slug] }
      say(`\n${text.configuration}\n${JSON.stringify({ mcpServers: { [id]: server } }, null, 2)}`)
    }
    return 0
  }

  // Who joined with this invitation before comes back as the same guest, without the password.
  const kept = await file.read()
  const before =
    kept !== null &&
    typeof kept === 'object' &&
    hexOf(kept.payload.inviteId) === hexOf(invitation.payload.inviteId)
      ? kept
      : null
  if (before) {
    const seat = { ...before, ...invitation }
    try {
      const welcome = await enter(seat)
      await file.write(seat)
      return joined(welcome)
    } catch (error) {
      const problem = error instanceof VisitError ? error.problem : undefined
      if (problem !== 'password') {
        say(text.problem[problem ?? 'invalid'])
        return 1
      }
    }
  }

  const usual = before?.name ?? NAMES[asked.slug] ?? text.defaultName
  let name = normalizeGuestName(asked.name)
  if (!name) {
    const answer = options.password === undefined ? await questions.ask(text.name, usual) : ''
    name = normalizeGuestName(answer) ?? usual
  }
  const keys = before ?? (await newKey())
  for (let tries = 1; ; tries++) {
    const password = options.password ?? (await questions.askHidden(text.password))
    if (password === null) {
      say(text.noPassword)
      return 1
    }
    let problem: keyof typeof text.problem = 'password'
    if (isSharePassword(password)) {
      say(text.joining)
      const { inviteId, host } = invitation.payload
      const psk = await shareKey(password, inviteId, host.secret)
      const seat: Seat = { ...invitation, name, key: keys.key, rawKey: keys.rawKey, psk }
      try {
        const welcome = await enter(seat)
        await file.write(seat)
        return joined(welcome)
      } catch (error) {
        problem = (error instanceof VisitError && error.problem) || 'invalid'
      }
    }
    say(text.problem[problem])
    if (problem !== 'password' || options.password !== undefined || tries >= TRIES) return 1
  }
}
