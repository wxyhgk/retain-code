// `account-server.json`: the self-hosted account service this computer uses in place of the
// project's own. Its address is the relay's and the web client's too. Every process reads it once
// as it starts, so a change takes a restart.

import { rm } from 'node:fs/promises'
import { isIP } from 'node:net'
import { join } from 'node:path'
import { isLocalHost } from '@shared/remote/address'
import { RELAY_URL_ENV } from '@shared/remote/relay'
import { readJsonFile, writeFileAtomic } from '../../../common/node/json-file'
import { ACCOUNT_URL, ACCOUNT_URL_ENV } from './service'

const VERSION = 1

const serverFile = (dataPath: string): string => join(dataPath, 'account-server.json')

function isOwnNetwork(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, '')
  return (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host === '::1' ||
    (isIP(host) === 4 && host.startsWith('127.')) ||
    isLocalHost(host)
  )
}

/**
 * The origin of the service an address names, or null when it is not one to send a sign-in to:
 * over plain http only on this computer or a network of one's own. `https` goes without saying.
 */
export function parseAccountServer(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > 2048) return null
  const text = value.trim()
  const url = URL.parse(/^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `https://${text}`)
  if (!url?.hostname || url.username || url.password || url.search || url.hash) return null
  if (url.pathname !== '/') return null
  if (url.protocol === 'https:') return url.origin
  return url.protocol === 'http:' && isOwnNetwork(url.hostname) ? url.origin : null
}

/** The service kept for this computer, or null for the project's own. */
export async function readAccountServer(
  dataPath: string,
  warn: (message: string) => void = () => {},
): Promise<string | null> {
  const file = serverFile(dataPath)
  const read = await readJsonFile(file)
  if (read.kind === 'missing') return null
  const url = read.kind === 'ok' ? parseAccountServer((read.value as { url?: unknown })?.url) : null
  if (!url) warn(`${file} names no account server; using ${ACCOUNT_URL}`)
  return url
}

/** Keeps the service for the next start; null goes back to the project's own. */
export async function writeAccountServer(dataPath: string, url: string | null): Promise<void> {
  const file = serverFile(dataPath)
  if (!url || url === ACCOUNT_URL) return rm(file, { force: true })
  await writeFileAtomic(file, `${JSON.stringify({ version: VERSION, url }, null, 2)}\n`)
}

/**
 * The environment with the kept service's address as that of the account service and the relay.
 * What the environment itself says goes first. It is a copy, so no shell or agent inherits it.
 */
export async function accountEnv(
  env: NodeJS.ProcessEnv,
  dataPath: string,
  warn?: (message: string) => void,
): Promise<NodeJS.ProcessEnv> {
  if (env[ACCOUNT_URL_ENV]?.trim()) return env
  const url = await readAccountServer(dataPath, warn)
  if (!url) return env
  return { ...env, [ACCOUNT_URL_ENV]: url, [RELAY_URL_ENV]: env[RELAY_URL_ENV]?.trim() || url }
}

/**
 * Whether the account is at a server of the user's own, which has no Marketplace: that one is then
 * read at the project's service, always without the sign-in, which is not for it.
 */
export function hasOwnAccountServer(env: NodeJS.ProcessEnv, accountBase: string): boolean {
  return !env[ACCOUNT_URL_ENV]?.trim() && accountBase !== ACCOUNT_URL
}
