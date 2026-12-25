// What the program keeps of one invitation, beside itself in a folder of its own: the guest's key,
// so the agent comes back as the same guest, and the one made from the password. Only the user
// reads the file; the password itself is kept nowhere.

import { randomBytes } from 'node:crypto'
import { chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { GuestProblem } from '@shared/guest'
import { importKeyPair, type KeyPair } from '@shared/remote/noise'
import { decodeRelayBytes, encodeRelayBytes } from '@shared/remote/relay'
import { decodeShare, encodeShare, type SharePayload } from '@shared/remote/share'

export interface Invitation {
  /** Where the invitation's page is served. */
  origin: string
  payload: SharePayload
}

export interface Seat extends Invitation {
  name: string
  key: KeyPair
  /** The 32 raw bytes of the private key, as the file keeps it. */
  rawKey: Uint8Array
  psk: Uint8Array
}

/** Why there is no seat to come back to: the host ended it, or nobody joined here yet. */
export type SeatEnd = Extract<GuestProblem, 'ended' | 'removed'>

const KEY_BYTES = 32
const SLUG = /^[a-z0-9][a-z0-9-]{0,39}$/

export const isSlug = (value: unknown): value is string =>
  typeof value === 'string' && SLUG.test(value)

/** Reads an invitation's link, as the page's address or copied out of it. */
export function parseLink(link: string): Invitation | null {
  let url: URL
  try {
    url = new URL(link.trim())
  } catch {
    return null
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
  const payload = decodeShare(url.hash.slice(1))
  return payload && { origin: url.origin, payload }
}

export class SeatFile {
  readonly path: string

  constructor(folder: string, slug: string) {
    if (!isSlug(slug)) throw new Error('Not a name for a seat')
    this.path = path.join(folder, `${slug}.json`)
  }

  async read(): Promise<Seat | SeatEnd | null> {
    let value: Record<string, unknown>
    try {
      value = JSON.parse(await readFile(this.path, 'utf8')) as Record<string, unknown>
    } catch {
      return null
    }
    const { version, ended, origin, share, name, key, psk } = value ?? {}
    if (version !== 1) return null
    if (ended === 'ended' || ended === 'removed') return ended
    const texts = [origin, share, name, key, psk]
    if (!texts.every((text): text is string => typeof text === 'string')) return null
    const payload = decodeShare(share as string)
    const raw = decodeRelayBytes(key as string)
    const secret = decodeRelayBytes(psk as string)
    if (!payload || raw?.length !== KEY_BYTES || secret?.length !== KEY_BYTES) return null
    return {
      origin: origin as string,
      payload,
      name: name as string,
      key: await importKeyPair(raw),
      rawKey: raw,
      psk: secret,
    }
  }

  async write({ origin, payload, name, rawKey, psk }: Omit<Seat, 'key'>): Promise<void> {
    await this.save({
      origin,
      share: encodeShare(payload),
      name,
      key: encodeRelayBytes(rawKey),
      psk: encodeRelayBytes(psk),
    })
  }

  /** The share is over for this guest: the keys go, and why stays, to say so the next time. */
  end(why: SeatEnd): Promise<void> {
    return this.save({ ended: why })
  }

  async remove(): Promise<void> {
    await rm(this.path, { force: true })
  }

  private async save(value: Record<string, unknown>): Promise<void> {
    const folder = path.dirname(this.path)
    await mkdir(folder, { recursive: true, mode: 0o700 })
    await chmod(folder, 0o700).catch(() => {})
    const temporary = `${this.path}.${randomBytes(6).toString('hex')}`
    try {
      await writeFile(temporary, JSON.stringify({ version: 1, ...value }), { mode: 0o600 })
      await rename(temporary, this.path)
    } catch (error) {
      await rm(temporary, { force: true })
      throw error
    }
  }
}
