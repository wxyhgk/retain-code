// The artifact type viewers' build: one entry per viewer, each a script and a stylesheet named
// after it, into out/viewers/. Main and the remote host serve them on every typed artifact's
// origin, whose page loads them by relative paths, so the build's paths are relative too.

import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import { noCircularChunks } from './tools/build/no-circular-chunks.ts'
import { viewerParts } from './tools/build/viewer-parts.ts'

const source = (file: string): string => fileURLToPath(new URL(file, import.meta.url))

export default defineConfig({
  root: source('src/frontend/renderer/src/viewers'),
  base: './',
  resolve: {
    alias: [
      { find: '@shared', replacement: source('src/common/shared') },
      { find: '@renderer', replacement: source('src/frontend/renderer/src') },
      { find: /^cn$/, replacement: source('src/frontend/renderer/src/lib/utils.ts') },
    ],
  },
  plugins: [react(), tailwindcss(), noCircularChunks(), viewerParts()],
  build: {
    outDir: source('out/viewers'),
    emptyOutDir: true,
    minify: true,
    cssCodeSplit: true,
    rolldownOptions: {
      input: {
        document: source('src/frontend/renderer/src/viewers/document/main.tsx'),
        slides: source('src/frontend/renderer/src/viewers/slides/main.tsx'),
        sheet: source('src/frontend/renderer/src/viewers/sheet/main.tsx'),
        diagram: source('src/frontend/renderer/src/viewers/diagram/main.tsx'),
      },
      output: {
        entryFileNames: '[name].js',
        chunkFileNames: 'chunks/[name]-[hash].js',
        assetFileNames: (asset) =>
          asset.names.some((name) => name.endsWith('.css'))
            ? '[name][extname]'
            : 'assets/[name]-[hash][extname]',
        codeSplitting: {
          groups: [
            // Shared with Mermaid's lazy MathML path; keep out of `document.js` so chunks never
            // import back into the entry file.
            {
              name: 'vendor-katex',
              test: /node_modules[\\/]katex[\\/].*\.(?:m?js|cjs)$/,
              includeDependenciesRecursively: false,
              priority: 30,
            },
          ],
        },
      },
    },
  },
})
