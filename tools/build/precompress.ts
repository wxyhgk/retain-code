// A Vite plugin that puts a Brotli and a gzip copy beside each built file that compresses well, as
// `name.js.br` and `name.js.gz`, so the server sends small files without compressing on each
// request. Browsers take Brotli over https and from this computer alone, and gzip over plain http.

import { readdir, readFile, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { brotliCompress, constants, gzip } from 'node:zlib'
import type { Plugin } from 'vite'

const TEXT = /\.(?:js|mjs|css|html|svg|json|webmanifest|wasm|txt|ttf|bcmap|ico)$/
/** Below this, the headers and the packets cost more than the bytes saved. */
const MIN_BYTES = 1024
/** What a page loads, worth Brotli's slowest pass; anything else takes a fast one. */
const PAGE_FILE = /^(?:index\.html|assets[\\/][^\\/]+\.(?:js|css|svg))$/
const FAST_QUALITY = 9
/** A copy has to save at least this share of the file. */
const MIN_SAVED = 0.1

const brotli = promisify(brotliCompress)
const deflate = promisify(gzip)

async function compress(file: string, quality: number): Promise<void> {
  const bytes = await readFile(file)
  if (bytes.length < MIN_BYTES) return
  const copies = await Promise.all([
    brotli(bytes, {
      params: {
        [constants.BROTLI_PARAM_QUALITY]: quality,
        [constants.BROTLI_PARAM_SIZE_HINT]: bytes.length,
      },
    }),
    deflate(bytes, { level: constants.Z_BEST_COMPRESSION }),
  ])
  for (const [index, suffix] of ['.br', '.gz'].entries()) {
    const copy = copies[index]!
    if (copy.length <= bytes.length * (1 - MIN_SAVED)) await writeFile(`${file}${suffix}`, copy)
  }
}

export function precompress(): Plugin {
  let outDir = ''
  return {
    name: 'kettu:precompress',
    apply: 'build',
    configResolved(config) {
      outDir = path.resolve(config.root, config.build.outDir)
    },
    // After every other plugin has written its files, and changed the page's HTML.
    closeBundle: {
      order: 'post',
      sequential: true,
      async handler() {
        const entries = await readdir(outDir, { recursive: true, withFileTypes: true })
        const files = entries
          .filter((entry) => entry.isFile() && TEXT.test(entry.name))
          .map((entry) => path.join(entry.parentPath, entry.name))
        const next = files.values()
        const work = async (): Promise<void> => {
          for (const file of next) {
            const own = PAGE_FILE.test(path.relative(outDir, file))
            await compress(file, own ? constants.BROTLI_MAX_QUALITY : FAST_QUALITY)
          }
        }
        await Promise.all(Array.from({ length: os.availableParallelism() }, work))
      },
    },
  }
}
