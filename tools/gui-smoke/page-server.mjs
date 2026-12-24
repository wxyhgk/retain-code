// @ts-check
// Builds the renderer from its sources with a way to fill its stores (`window.crowdStores` and
// `window.seeds`, from src/frontend/renderer/src/smoke), which the app's own build has not, and serves it for the
// layout check. Each run has a build of its own, so several can go on at once.
import { rmSync } from 'node:fs'
import { resolve } from 'node:path'
import { loadConfigFromFile } from 'electron-vite'
import { build, preview } from 'vite'

/** @returns {import('vite').Plugin} */
const seeded = () => ({
  name: 'kettu:layout-seed',
  enforce: 'pre',
  transform(code, id) {
    if (!id.replaceAll('\\', '/').endsWith('/renderer/src/main.tsx')) return null
    return `${code}
void import('./smoke/seed').then((it) => Object.assign(window, it))
Object.assign(window, { seeds: import.meta.glob('./smoke/seeds/*.ts') })
`
  },
})

/**
 * @param {string} name keeps runs that go on at once apart
 * @returns {Promise<{ url: string, close(): Promise<void> }>}
 */
export async function servePage(name) {
  const { config } = await loadConfigFromFile({ command: 'build', mode: 'production' })
  const renderer = /** @type {any} */ (config).renderer
  const outDir = resolve('node_modules/.cache/layout-page', name)
  // The budget for a start's chunks is the app's build's concern, and the seed changes them.
  const plugins = renderer.plugins.flat(9).filter((/** @type {any} */ it) => {
    return it && it.name !== 'kettu:no-circular-chunks'
  })
  await build({
    ...renderer,
    configFile: false,
    base: './',
    logLevel: 'error',
    plugins: [...plugins, seeded()],
    build: {
      ...renderer.build,
      outDir,
      emptyOutDir: true,
      minify: false,
      target: 'chrome140',
      rolldownOptions: {
        ...renderer.build.rolldownOptions,
        input: { index: resolve('src/frontend/renderer/index.html') },
        output: {},
      },
    },
  })
  const server = await preview({
    configFile: false,
    logLevel: 'error',
    root: outDir,
    build: { outDir },
    preview: { port: 0, host: 'localhost' },
  })
  const url = server.resolvedUrls?.local[0]
  if (!url) throw new Error('the page server has no address')
  return {
    url,
    close: async () => {
      await server.close()
      rmSync(outDir, { recursive: true, force: true })
    },
  }
}
