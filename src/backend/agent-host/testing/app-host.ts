// A host that runs one mini app from the folder it is given and says its port, for the test that
// kills it.

import type { Platform } from '@shared/platform'
import { AppRunner } from '../mini-apps/runner'
import { processControl } from '../system/process-tree'

const platform = process.platform as Platform
const runner = new AppRunner({
  platform,
  env: () => process.env,
  allowed: () => true,
  control: processControl(platform),
  changed: () => {},
  log: () => {},
})
const app = {
  id: 'demo',
  folder: process.argv[2]!,
  dev: { command: [process.execPath, 'server.cjs', '{port}'] },
}
void runner.start(app).then(() => console.log(runner.address('demo')?.port))
setInterval(() => {}, 1_000)
