// The host's end of the keeper, with the agents an earlier host left running there.

import { KeeperClient } from '../keeper/client'
import type { KeptAgent } from '../keeper/protocol'
import type { HostOptions } from './options'
import { writeLog } from '@shared/log/process-log'

export async function findKept(
  options: HostOptions,
): Promise<{ keeper: KeeperClient | null; left: KeptAgent[] }> {
  const { keeperHostPath, nodeRuntime, userDataPath } = options
  if (!keeperHostPath) return { keeper: null, left: [] }
  const keeper = new KeeperClient({
    userDataPath,
    nodeRuntime,
    hostPath: keeperHostPath,
    log: (level, message) => writeLog(level, 'keeper', message),
  })
  const left = await keeper.probe()
  if (left.length > 0) writeLog('info', 'keeper', `${left.length} agent(s) ran on without the app`)
  return { keeper, left }
}
