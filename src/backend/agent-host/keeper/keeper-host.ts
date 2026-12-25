// The keeper's process: started by the agent host as `<node> <this file> <socket> [<variable>...]`,
// apart from the app, so that it and its agents go on when the app quits, updates or crashes. The
// variables named are the ones that only started this process. It is never imported.

import { unlinkSync } from 'node:fs'
import { connectPort, listenPorts } from '@shared/socket-port'
import type { PortChannel } from '@shared/port-channel'
import { Keeper } from './keeper'
import type { FromKeeper } from './protocol'

async function main(): Promise<void> {
  const [socket, ...own] = process.argv.slice(2)
  if (!socket) throw new Error('No socket was given')
  for (const name of own) delete process.env[name]
  const leave = (): void => {
    try {
      unlinkSync(socket)
    } catch {
      // Already gone.
    }
    process.exit(0)
  }
  const other = await connectPort(socket).catch(() => null)
  if (other) {
    // Another one runs already.
    other.close()
    process.exit(0)
  }
  try {
    unlinkSync(socket)
  } catch {
    // None was left behind.
  }
  const keeper = new Keeper({ done: leave })
  // Ending here would end every agent with it, and lose what they wrote.
  process.on('uncaughtException', (error) => keeper.note(`Kept going after ${String(error)}`))
  const mask = process.umask(0o077)
  await listenPorts(socket, (port) => keeper.connect(port as PortChannel<FromKeeper>))
  process.umask(mask)
}

// A terminal or a log-out that ends the app's group is not meant for the agents kept here.
process.on('SIGHUP', () => {})

main().catch(() => process.exit(1))
