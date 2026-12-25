// The entry of a host process while the app has a compile cache: it turns the cache on, then loads
// the host's own module.

import { createRequire } from 'node:module'
import { setFlagsFromString } from 'node:v8'
import { startCompileCache } from './compile-cache'

const [modulePath, cacheDir] = process.argv.splice(-2)
// V8's baseline compiler keeps machine code of whatever ran a few times, 8 MB in an agent host that
// ran some sessions. Without it such code stays bytecode, and what is hot is optimized as before.
setFlagsFromString('--no-sparkplug')
startCompileCache(cacheDir!)
createRequire(modulePath!)(modulePath!)
