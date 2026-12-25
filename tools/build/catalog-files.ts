// Leaves the interface texts the main process and the hosts read out of their bundles, in JSON
// files beside them. V8 keeps a bundle's source as long as the process runs, and these catalogs
// were 1.5 MB of it in every process, beside the parsed texts themselves. A file's text goes as
// soon as it is parsed.

import { readFile } from 'node:fs/promises'
import path from 'node:path'
import type { Plugin } from 'vite'

/** The large ones, all imported whole. */
const CATALOG = /[\\/]locales[\\/]([\w-]+)[\\/](host|settings|usage|main)\.json$/
const PLACE = /__KETTU_CATALOG_([\w.-]+?)__/g

export function catalogFiles(): Plugin {
  return {
    name: 'kettu:catalog-files',
    enforce: 'pre',
    load: {
      filter: { id: CATALOG },
      async handler(id) {
        const [, locale, name] = CATALOG.exec(id)!
        const file = `${locale}.${name}`
        this.addWatchFile(id)
        this.emitFile({
          type: 'asset',
          fileName: `chunks/locales/${file}.json`,
          source: JSON.stringify(JSON.parse(await readFile(id, 'utf8'))),
        })
        return {
          code: [
            `import { readFileSync } from 'node:fs'`,
            `import { join } from 'node:path'`,
            `export default JSON.parse(`,
            `  readFileSync(join(__dirname, '__KETTU_CATALOG_${locale}.${name}__'), 'utf8'),`,
            `)`,
          ].join('\n'),
          moduleType: 'js',
          moduleSideEffects: false,
        }
      },
    },
    renderChunk(code, chunk) {
      if (!code.includes('__KETTU_CATALOG_')) return null
      const folder = path.posix.relative(path.posix.dirname(chunk.fileName), 'chunks/locales')
      return {
        code: code.replace(PLACE, (_, file: string) => `${folder}/${file}.json`),
        map: null,
      }
    },
  }
}
