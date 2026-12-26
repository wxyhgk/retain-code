// A Vite plugin that bundles the program a guest's coding agent joins a share with, as one file
// for Node.js, into the web client's build: a host then serves the program of its own version
// beside the page of its invitations.

import { build, type Plugin, type Rolldown } from 'vite'
import { asciiChunks } from './ascii-chunks.ts'

/** `entry` is the program's module, which runs on being loaded; `fileName` is what it is served as. */
export function agentGuest(
  entry: string,
  { fileName, ...given }: { fileName: string; shared: string; version: string },
): Plugin {
  return {
    name: 'kettu:agent-guest',
    apply: 'build',
    async generateBundle() {
      this.emitFile({ type: 'asset', fileName, source: await program(entry, given) })
    },
  }
}

export async function program(
  entry: string,
  { shared, version }: { shared: string; version: string },
): Promise<string> {
  const built = (await build({
    configFile: false,
    logLevel: 'warn',
    publicDir: false,
    define: { __KETTU_VERSION__: JSON.stringify(version) },
    resolve: { alias: { '@shared': shared } },
    ssr: { noExternal: true },
    plugins: [asciiChunks()],
    build: {
      write: false,
      ssr: entry,
      target: 'node20',
      minify: true,
      rolldownOptions: {
        // ws takes these two only where they are installed.
        external: [/^node:/, 'bufferutil', 'utf-8-validate'],
        output: { format: 'es', codeSplitting: false, banner: '#!/usr/bin/env node' },
      },
    },
  })) as Rolldown.RolldownOutput | Rolldown.RolldownOutput[]
  const [output, ...rest] = (Array.isArray(built) ? built[0]! : built).output
  if (rest.length > 0) throw new Error('The program for agents is more than one file')
  return output.code
}
