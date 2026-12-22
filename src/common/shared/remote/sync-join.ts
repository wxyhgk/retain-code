// A paired desktop app signing another computer's config sync in to the account its own goes by:
// what that computer says of itself first, and the sign-in and keys it is then handed.

import { clientInfo, type ClientInfo } from '../account-api'
import { normalizeEmail, parseAccountKeys } from '../account-key'
import { isAccountId } from './protocol'

export interface SyncJoinable {
  /**
   * `open` takes a sign-in, `ended` had one its service ended, `left` was signed out by its user,
   * and `other` syncs some other way.
   */
  state: 'open' | 'ended' | 'signed-in' | 'left' | 'other'
  /** The service it is or was signed in to. */
  server: string | null
  /** How the account's page is to list it. */
  client: ClientInfo
}

export interface SyncJoin {
  server: string
  account: { id: string; email: string; name: string | null; avatarUrl: string | null }
  subscription: string
  refreshToken: string
  keys: { pairing: string; sync: string }
}

const STATES: readonly unknown[] = ['open', 'ended', 'signed-in', 'left', 'other']

const record = (value: unknown): Record<string, unknown> | null =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null

const isText = (value: unknown, max: number): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= max

/** A daemon's answer, or null when it is none. */
export function parseJoinable(value: unknown): SyncJoinable | null {
  const answer = record(value)
  const client = record(answer?.client)
  if (!answer || !client || !STATES.includes(answer.state)) return null
  const { name, os, arch, version, device_id } = client
  if (!isText(name, 512) || !isText(os, 512) || !isText(arch, 512)) return null
  return {
    state: answer.state as SyncJoinable['state'],
    server: isText(answer.server, 2048) ? answer.server : null,
    client: clientInfo({
      kind: 'daemon',
      name,
      os,
      arch,
      version: typeof version === 'string' ? version : null,
      ...(typeof device_id === 'string' ? { device_id } : {}),
    }),
  }
}

/** The sign-in as it came from a device, or null when it is none; the address is checked apart. */
export function parseSyncJoin(value: unknown): SyncJoin | null {
  const given = record(value)
  const account = record(given?.account)
  if (!given || !account || !parseAccountKeys(given.keys)) return null
  const { id, email, name, avatarUrl } = account
  const { server, subscription, refreshToken } = given
  if (!isAccountId(id) || normalizeEmail(email) === null) return null
  if (name !== null && !isText(name, 100)) return null
  if (avatarUrl !== null && !isText(avatarUrl, 2048)) return null
  if (!isText(server, 2048) || !isText(subscription, 64) || !isText(refreshToken, 4096)) return null
  const { pairing, sync } = given.keys as SyncJoin['keys']
  return {
    server,
    account: { id, email: email as string, name, avatarUrl },
    subscription,
    refreshToken,
    keys: { pairing, sync },
  }
}
