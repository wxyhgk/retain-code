// Entry of the `kettu` command, built into out/daemon/main.cjs: finds the compiled code kept on
// disk, which has to be there before the first bundle loads, then runs the CLI.

import { openCompileCache } from './compile-cache'

openCompileCache(process.argv[2])
void import('./main')
