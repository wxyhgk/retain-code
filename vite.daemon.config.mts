// The daemon's build: the `kettu` CLI and the hosts it forks, for Node.js, into out/daemon/. Every
// package is bundled except node-pty and node-datachannel, which are native and load from beside
// the bundle.

import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { defineConfig, type Plugin } from 'vite'
import { asciiChunks } from './tools/build/ascii-chunks'
import { lazyChunks, lazyGroups } from './tools/build/lazy-chunks'
import { csstreeInlineData } from './tools/build/csstree-inline-data'
import { pageRuntime } from './tools/build/page-runtime'
import { ssh2PureJs } from './tools/build/ssh2-pure-js'
import {
  protocolBridgeNotice,
  standaloneThirdPartyNotices,
} from './tools/build/third-party-notices'

const root = fileURLToPath(new URL('.', import.meta.url))
const source = (file: string): string => fileURLToPath(new URL(file, import.meta.url))

// The daemon runs without Electron, so an import of it anywhere in its graph fails the build.
function noElectron(): Plugin {
  return {
    name: 'kettu:no-electron',
    enforce: 'pre',
    resolveId(id, importer) {
      if (id === 'electron' || id.startsWith('electron/')) {
        this.error(`${importer ?? 'An entry'} imports ${id}, which the daemon runs without`)
      }
      return null
    },
  }
}

// The plugin host's script engine, which it reads as a file from beside the bundles.
function pluginEngine(): Plugin {
  const file = createRequire(import.meta.url).resolve('@jitl/quickjs-wasmfile-release-sync/wasm')
  return {
    name: 'kettu:plugin-engine',
    generateBundle() {
      this.emitFile({ type: 'asset', fileName: 'quickjs.wasm', source: readFileSync(file) })
    },
  }
}

// Large packages that a daemon may run for days without.
const LAZY = {
  zod: ['zod', 'zod-to-json-schema'],
  ssh2: ['ssh2', 'asn1', 'bcrypt-pbkdf', 'tweetnacl', 'safer-buffer'],
  'css-tree': ['css-tree', 'mdn-data', 'source-map-js'],
  tldts: ['tldts', 'tldts-core'],
  yaml: ['yaml'],
  toml: ['@decimalturn/toml-patch'],
  jszip: ['jszip', 'pako', 'readable-stream'],
  mcp: ['@modelcontextprotocol/sdk'],
  acp: ['@agentclientprotocol/sdk'],
}

export default defineConfig({
  root,
  resolve: { alias: { '@shared': source('src/common/shared') } },
  ssr: { noExternal: true },
  plugins: [
    noElectron(),
    ssh2PureJs(),
    csstreeInlineData(),
    pluginEngine(),
    standaloneThirdPartyNotices(
      root,
      ['node-pty', 'node-datachannel'],
      [protocolBridgeNotice(root)],
    ),
    pageRuntime(source('src/common/shared/artifact-runtime/runtime.ts')),
    lazyChunks(),
    asciiChunks(),
  ],
  build: {
    ssr: true,
    outDir: source('out/daemon'),
    emptyOutDir: true,
    rolldownOptions: {
      input: {
        main: source('src/server/daemon/entry.ts'),
        cli: source('src/server/daemon/main.ts'),
        'agent-host': source('src/backend/agent-host/node-main.ts'),
        'terminal-host': source('src/backend/terminal-host/node-main.ts'),
        'device-host': source('src/backend/device-host/node-main.ts'),
        'plugin-host': source('src/backend/plugin-host/node-main.ts'),
        'remote-host': source('src/backend/remote-host/node-main.ts'),
        'thread-worker': source('src/backend/agent-host/threads/worker.ts'),
        'usage-worker': source('src/backend/agent-host/usage/worker.ts'),
        'agy-worker': source('src/backend/agent-host/acp/agy-worker.ts'),
        'session-router': source('src/backend/agent-host/session-router/router.ts'),
        'cline-host': source('src/backend/agent-host/cline/cline-host.ts'),
      },
      external: [/^node:/, 'node-pty', /^node-datachannel(\/|$)/],
      output: {
        format: 'cjs',
        // V8 keeps the source of what it runs in memory, so the bundles leave out comments and
        // blanks. Names stay, for the stacks in logs and problem reports.
        minify: { compress: false, mangle: false, codegen: { removeWhitespace: true } },
        codeSplitting: { groups: lazyGroups(LAZY) },
        entryFileNames: '[name].cjs',
        chunkFileNames: 'chunks/[name]-[hash].cjs',
      },
    },
  },
})
