// The self-hosted account service's build, for Node.js, into out/account-server/: one file that
// needs no node_modules. `pnpm build:account-server` puts the web client it serves beside it.

import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vite'

const source = (file: string): string => fileURLToPath(new URL(file, import.meta.url))

export default defineConfig({
  root: source('.'),
  resolve: { alias: { '@shared': source('src/common/shared') } },
  ssr: { noExternal: true },
  build: {
    ssr: true,
    outDir: source('out/account-server'),
    emptyOutDir: true,
    minify: false,
    rolldownOptions: {
      input: { 'kettu-account': source('src/server/account-server/main.ts') },
      external: [/^node:/],
      output: { format: 'es', entryFileNames: '[name].mjs' },
    },
  },
})
