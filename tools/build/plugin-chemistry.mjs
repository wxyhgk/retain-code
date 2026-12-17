// @ts-check
// Builds the pages of packages/plugin-chemistry: each editor there is one offline HTML file with
// its script and styles inside. The result is committed, since a plugin is installed as it is.
//
//   node tools/build/plugin-chemistry.mjs
//   node tools/build/plugin-chemistry.mjs --fast-mol <a checkout of fast-mol>
//
// The second also renews vendor/fast-mol.mjs from the checkout: its viewer and readers alone. The
// `themes` entry stays out, as its color tables come from GPLv3 projects (see fast-mol's notices).
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { build } from 'vite'

const ROOT = fileURLToPath(new URL('../../packages/plugin-chemistry/', import.meta.url))
const PAGES = ['structure', 'output', 'energy', 'input']
const VIRTUAL = '\0entry'

/**
 * @param {string} entry
 * @param {{ format: 'es' | 'iife', minify: boolean }} options
 */
async function bundle(entry, { format, minify }) {
  /** @type {string[]} */
  const modules = []
  const result = await build({
    configFile: false,
    logLevel: 'warn',
    root: ROOT,
    plugins: [
      {
        name: 'entry',
        enforce: 'pre',
        resolveId: (_id, importer) => (importer ? null : VIRTUAL),
        load: (id) => (id === VIRTUAL ? entry : null),
        buildEnd() {
          modules.push(...this.getModuleIds())
        },
      },
    ],
    build: {
      write: false,
      target: 'es2022',
      minify,
      lib: { entry: 'entry', formats: [format], name: 'page', fileName: 'page' },
    },
  })
  const [output] = Array.isArray(result) ? result : [result]
  if (!output || !('output' in output)) throw new Error('Vite gave no output')
  return { code: output.output[0].code, modules }
}

/** @param {string} checkout */
async function vendorFastMol(checkout) {
  const from = (/** @type {string} */ file) => JSON.stringify(path.resolve(checkout, 'src', file))
  const { code, modules } = await bundle(
    `export { createViewer, perceiveBonds } from ${from('molview.ts')}
     export { defaultIsovalue, parseCube, parseFchk, parseMol } from ${from('io/index.ts')}`,
    { format: 'es', minify: false },
  )
  const themes = modules.filter((id) => /[\\/]src[\\/](?:themes\.ts|look[\\/]catalogue)/.test(id))
  if (themes.length > 0) throw new Error(`fast-mol's themes must stay out: ${themes.join(', ')}`)
  const license = readFileSync(path.join(checkout, 'LICENSE'), 'utf8').trim()
  const { version } = JSON.parse(readFileSync(path.join(checkout, 'package.json'), 'utf8'))
  writeFileSync(
    path.join(ROOT, 'vendor/fast-mol.mjs'),
    `/*!\n * fast-mol ${version} without its themes, bundled by tools/build/plugin-chemistry.mjs.\n *\n` +
      `${license.replace(/^/gm, ' * ').replace(/ +$/gm, '')}\n */\n${code}`,
  )
}

/** @param {string} page */
async function buildPage(page) {
  const { code } = await bundle(`import ${JSON.stringify(`${ROOT}src/${page}.mjs`)}`, {
    format: 'iife',
    minify: true,
  })
  const css = readFileSync(path.join(ROOT, 'src/page.css'), 'utf8')
  // Inside a script element only these two sequences could end it or change how it is read.
  const script = code.replaceAll(/<(?=\/script|!--)/gi, '\\x3c')
  mkdirSync(path.join(ROOT, 'sh.kettu/editors'), { recursive: true })
  writeFileSync(
    path.join(ROOT, `sh.kettu/editors/${page}.html`),
    `<!doctype html>
<!-- Built by tools/build/plugin-chemistry.mjs from packages/plugin-chemistry/src; do not edit.
     Licenses: packages/plugin-chemistry/THIRD-PARTY-NOTICES.md -->
<html>
<head>
<meta charset="utf-8">
<style>
${css}</style>
</head>
<body>
<div id="app"></div>
<script>${script}</script>
</body>
</html>
`,
  )
}

const { values } = parseArgs({ options: { 'fast-mol': { type: 'string' } } })
if (values['fast-mol']) await vendorFastMol(values['fast-mol'])
for (const page of PAGES) await buildPage(page)
