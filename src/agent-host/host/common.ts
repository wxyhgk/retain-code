// Helpers more than one part of the agent host uses.

import type { PortErrorCode } from '@shared/port-rpc'
import type { PortDevice } from '@shared/remote/device'
import { HARNESSES_FOLDER, KETTU_HOME_FOLDER } from '@shared/storage'
import type { FromDevice } from '@shared/thread'
import os from 'node:os'
import path from 'node:path'
import { HostError } from '../errors'
import { MemoryError, type MemoryErrorCode } from '../memory/errors'
import type { HostOptions } from './options'

/** What a message or answer from a paired device's port keeps of it; none from a window. */
export function fromDevice(device: PortDevice | null): FromDevice | undefined {
  return device ? { id: device.id, name: device.name } : undefined
}

export const MEMORY_ERRORS: Record<MemoryErrorCode, PortErrorCode> = {
  invalid: 'invalid_params',
  secret: 'invalid_params',
  full: 'conflict',
  not_found: 'not_found',
  conflict: 'conflict',
  off: 'unavailable',
  unavailable: 'unavailable',
  read_only: 'forbidden',
}

/** The address of Kettu's connector service, which development may point elsewhere. */
export function connectorUrl(): string {
  return (
    process.env.KETTU_CONNECTORS_URL?.trim().replace(/\/+$/, '') || 'https://connectors.kettu.sh'
  )
}

/** How a session's agent reached a library server it was handed. */
export interface McpHanded {
  name: string
  how: 'router' | 'agent' | 'gateway'
}

/** Runs a memory request, its refusals crossing the port with `memory_<code>` as `data.reason`. */
export async function memoryCall<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run()
  } catch (error) {
    if (!(error instanceof MemoryError)) throw error
    throw new HostError(MEMORY_ERRORS[error.code], error.message, {
      reason: `memory_${error.code}`,
    })
  }
}

export function harnessesFolder(options: HostOptions): string {
  return (
    options.harnessesDir ??
    path.join(options.homeDir ?? os.homedir(), KETTU_HOME_FOLDER, HARNESSES_FOLDER)
  )
}
