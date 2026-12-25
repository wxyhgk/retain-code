// The push gateway as the server's settings turn it on: `KETTU_ACCOUNT_PUSH_URL`, the address the
// computers reach it at, and the APNs key of the app's developer, a file and three names.

import { parseAccountServer } from '../../common/node/account-address'
import type { Accounts } from './accounts'
import { Apns, readApnsKey } from './apns'
import { loadPassKey, PushGateway, type PushGatewayOptions } from './push-gateway'

const NAMES = [
  'KETTU_ACCOUNT_PUSH_URL',
  'KETTU_ACCOUNT_APNS_KEY',
  'KETTU_ACCOUNT_APNS_KEY_ID',
  'KETTU_ACCOUNT_APNS_TEAM_ID',
  'KETTU_ACCOUNT_APNS_TOPIC',
] as const

/** Points a development run at something that stands in for Apple. */
const APNS_URL = 'KETTU_ACCOUNT_APNS_URL'

/** The gateway, or null when no setting names one; throws when they do not add up to one. */
export async function pushFromSettings(
  setting: (name: string) => string | null,
  data: string,
  accounts: Pick<Accounts, 'alive'>,
  log: PushGatewayOptions['log'],
): Promise<PushGateway | null> {
  const [address, file, keyId, teamId, topic] = NAMES.map(setting)
  if (!address && !file && !keyId && !teamId && !topic) return null
  if (!address || !file || !keyId || !teamId || !topic) {
    const missing = NAMES.filter((name) => !setting(name))
    throw new Error(`notifications also need ${missing.join(', ')}`)
  }
  const url = parseAccountServer(address)
  if (!url) throw new Error(`${NAMES[0]} is the address the computers reach this server at`)
  const key = await readApnsKey(file, { keyId, teamId, topic }).catch((error: Error) => {
    throw new Error(`cannot send notifications: ${error.message}`)
  })
  const stand = setting(APNS_URL)
  const apns = new Apns(key, stand ? { origins: { production: stand, sandbox: stand } } : {})
  return new PushGateway({ url, passKey: await loadPassKey(data), accounts, apns, log })
}
