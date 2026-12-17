// Signing the computer an account service runs on in to the account, as `kettu serve` runs both in
// one program. The browser that signed in with the password seals the account's keys to the
// computer's own key, the one its encrypted channel answers with, and the service passes them on.
// Only the service's own web page does this: an app elsewhere never gives a server keys it asks for.

import { encodeAccountKeys, parseAccountKeys, type AccountKeys } from './account-key'
import { generateKeyPair, Handshake, type KeyPair } from './remote/noise'
import { decodeRelayBytes, encodeRelayBytes } from './remote/relay'

const PROLOGUE = new TextEncoder().encode('kettu-account-computer/1')
const MAX_SEALED_CHARS = 1024

/** The account's keys, for the computer whose X25519 key this is alone. */
export async function sealForComputer(keys: AccountKeys, computer: string): Promise<string> {
  const remoteStaticKey = decodeRelayBytes(computer)
  if (remoteStaticKey?.length !== 32) throw new Error('Not the key of a computer')
  const handshake = await Handshake.create({
    pattern: 'IK',
    role: 'initiator',
    // Who sends them is proved by the sign-in the request carries.
    staticKey: await generateKeyPair(),
    remoteStaticKey,
    prologue: PROLOGUE,
  })
  const text = JSON.stringify(encodeAccountKeys(keys))
  return encodeRelayBytes(await handshake.writeMessage(new TextEncoder().encode(text)))
}

/** The keys sealed to `computer`, or null when they are not or were sealed to another. */
export async function openForComputer(
  sealed: unknown,
  computer: KeyPair,
): Promise<AccountKeys | null> {
  if (typeof sealed !== 'string' || sealed.length > MAX_SEALED_CHARS) return null
  const message = decodeRelayBytes(sealed)
  if (!message) return null
  const handshake = await Handshake.create({
    pattern: 'IK',
    role: 'responder',
    staticKey: computer,
    accept: () => true,
    prologue: PROLOGUE,
  })
  try {
    const text = new TextDecoder().decode(await handshake.readMessage(message))
    return parseAccountKeys(JSON.parse(text))
  } catch {
    return null
  }
}
