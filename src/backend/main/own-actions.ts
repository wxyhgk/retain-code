// The settings actions of the computer's own user that an agent runs for them. A paired device may
// do most of these through `HostAdmin`; what that keeps for the computer itself, such as removing
// another device or a relay, is here. Every parameter is checked as a device's would be.

import { isHarnessId, isRetiredHarness } from '@shared/agents'
import type { HostAdminMethod } from '@shared/remote/host-admin'
import { isOwnRelayId } from '@shared/remote/relay'
import { parseAddOwnRelayInput, parseRelayOrderInput, parseUpdateOwnRelayInput } from './own-relay'
import {
  AdminError,
  deviceIdArg,
  deviceName,
  fields,
  runnableProgram,
  typedPath,
  type HostAdminDeps,
} from './host-admin'

/** The requests of a paired device that serve the computer's own user as they are. */
const AS_DEVICE = [
  'settings.addAgent',
  'settings.renameAgent',
  'settings.setAgentColor',
  'settings.removeAgent',
  'sync.status',
  'sync.now',
  'sync.setEnabled',
  'sync.setDomain',
  'sshVault.get',
  'sshVault.setEnabled',
  'sshVault.upsertServer',
  'sshVault.deleteServers',
] as const satisfies readonly HostAdminMethod[]

const invalid = (message: string): AdminError => new AdminError('invalid_params', message)

export async function ownAction(
  deps: Pick<HostAdminDeps, 'settings' | 'platform' | 'remote' | 'remoteStatus'>,
  asDevice: (method: HostAdminMethod, params: unknown) => Promise<unknown>,
  method: string,
  params: unknown,
): Promise<unknown> {
  const { settings, platform, remote } = deps
  const shared = AS_DEVICE.find((name) => name === method)
  if (shared) return asDevice(shared, params)
  const missing = () => new AdminError('unavailable', 'This computer cannot do that.')
  if (settings.unread && method.startsWith('settings.')) throw missing()
  switch (method) {
    case 'settings.setAgentBinary': {
      const { harnessId, path } = fields(params)
      if (!isHarnessId(harnessId) || isRetiredHarness(harnessId)) {
        throw invalid(`Unknown harness "${String(harnessId)}"`)
      }
      if (path === null) settings.update({ agents: { [harnessId]: { binaryPath: null } } })
      else {
        const file = typedPath(path, 'path', platform)
        const program = await runnableProgram(file, platform, { allowNodeScripts: true })
        settings.setAgentBinary(harnessId, program)
      }
      return null
    }
    case 'settings.setShellPath': {
      const { path } = fields(params)
      if (path === null) settings.update({ terminal: { shellPath: null } })
      else {
        const shell = await runnableProgram(typedPath(path, 'path', platform), platform)
        settings.setShellPath(shell)
      }
      return null
    }
    case 'settings.setInboxDir': {
      const { path } = fields(params)
      settings.setInboxDir(path === null ? null : typedPath(path, 'path', platform))
      return null
    }
    case 'remote.status':
      return deps.remoteStatus()
    case 'remote.renameDevice': {
      const { id, name } = fields(params)
      if (await remote.renameDevice(deviceIdArg(id), deviceName(name))) return null
      throw new AdminError('unavailable', 'The device could not be renamed.')
    }
    case 'remote.removeDevice': {
      if (await remote.removeDevice(deviceIdArg(fields(params).id))) return null
      throw new AdminError('unavailable', 'The device could not be removed.')
    }
    case 'remote.addOwnRelay': {
      const input = parseAddOwnRelayInput(params)
      if (!input) throw invalid('A relay needs a URL and a valid key, pin and name.')
      if (!remote.addOwnRelay) throw missing()
      return remote.addOwnRelay(input)
    }
    case 'remote.updateOwnRelay': {
      const input = parseUpdateOwnRelayInput(params)
      if (!input) throw invalid('That is no id and valid fields of a relay.')
      if (!remote.updateOwnRelay) throw missing()
      return remote.updateOwnRelay(input)
    }
    case 'remote.removeOwnRelay': {
      const { id } = fields(params)
      if (!isOwnRelayId(id)) throw invalid('"id" must be the id of a relay of the user’s own.')
      if (!remote.removeOwnRelay) throw missing()
      await remote.removeOwnRelay(id)
      return null
    }
    case 'remote.reorderRelays': {
      const order = parseRelayOrderInput(fields(params).order)
      if (!order) throw invalid('"order" must be a list of relay slots.')
      if (!remote.reorderRelays) throw missing()
      await remote.reorderRelays(order)
      return null
    }
    default:
      throw new AdminError('unknown_method', `There is no action ${method}.`)
  }
}
