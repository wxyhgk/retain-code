// The host functions a plugin's script may call by name, answered in the plugin host itself. This
// object is the whole list: a name that is not an own key here goes to the agent host, which
// answers from a list of its own.

import type { LogLevel } from '@shared/log/process-log'
import {
  cryptoHmacSha256,
  cryptoSha256,
  encodingBase64Decode,
  encodingBase64Encode,
} from '../../common/node/plugin-crypto'

export interface HostFunctionContext {
  pluginId: string
  log(level: LogLevel, text: string): void
}

export type HostFunction = (context: HostFunctionContext, args: unknown[]) => unknown

export type HostFunctions = Readonly<Record<string, HostFunction>>

export const HOST_FUNCTIONS: HostFunctions = Object.freeze({
  'crypto.sha256': (_, [input]) => cryptoSha256(input),
  'crypto.hmacSha256': (_, [input]) => cryptoHmacSha256(input),
  'encoding.base64Encode': (_, [input]) => encodingBase64Encode(input),
  'encoding.base64Decode': (_, [input]) => encodingBase64Decode(input),
})
