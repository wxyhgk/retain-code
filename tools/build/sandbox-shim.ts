// Bundles a script that runs first in a frame as an IIFE string: the sandbox virtual filesystem
// shim for `virtual:kettu-sandbox-shim`, and the mini apps' for `virtual:kettu-app-shim`.

import { build, type Plugin, type Rolldown } from 'vite'

const ID = 'virtual:kettu-sandbox-shim'
/** Temporary global exposed by the bundled shim and deleted right after execution. */
export const SANDBOX_SHIM_GLOBAL = '__kettuSandboxShim'

/** `entry` exports `start(config)` for the script that runs first in a mini app's page. */
export function appShim(entry: string): Plugin {
  return sandboxShim(entry, 'virtual:kettu-app-shim', '__kettuAppShim')
}

/** `entry` exports `start(config)` for the sandbox bootstrap module. */
export function sandboxShim(entry: string, name = ID, global = SANDBOX_SHIM_GLOBAL): Plugin {
  const resolved = `\0${name}`
  return {
    name: `kettu:${name.slice('virtual:kettu-'.length)}`,
    resolveId(id) {
      return id === name ? resolved : null
    },
    async load(id) {
      if (id !== resolved) return null
      const built = (await build({
        configFile: false,
        logLevel: 'warn',
        publicDir: false,
        build: {
          write: false,
          minify: true,
          target: 'es2022',
          lib: { entry, formats: ['iife'], name: global },
        },
      })) as Rolldown.RolldownOutput | Rolldown.RolldownOutput[]
      const output = (Array.isArray(built) ? built[0]! : built).output[0]
      for (const module of output.moduleIds) {
        if (!module.startsWith('\0')) this.addWatchFile(module)
      }
      if (/<\/script/i.test(output.code)) throw new Error('The sandbox shim holds "</script"')
      return `export default ${JSON.stringify(output.code)}`
    },
  }
}
