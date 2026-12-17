import { describe, expect, it } from 'vitest'
import { parseAppMessage } from './app-frame-messages'
import { assembleAppPage } from './app-html'

const TYPES: Record<string, string> = { js: 'text/javascript', css: 'text/css', png: 'image/png' }

/** The page with Kettu's own scripts cut, and what its import map holds. */
async function assembled(
  html: string,
  files: Record<string, string>,
  url = '/',
): Promise<{ page: string; modules: Record<string, string> }> {
  const out = await assembleAppPage(html, url, (path) =>
    Promise.resolve(
      path in files
        ? { bytes: new TextEncoder().encode(files[path]), type: TYPES[path.split('.').pop()!]! }
        : null,
    ),
  )
  const map = /<script type="importmap">(.*?)<\/script>/s.exec(out)
  const { imports = {} } = (map ? JSON.parse(map[1]!) : {}) as { imports?: Record<string, string> }
  const modules = Object.fromEntries(
    Object.entries(imports).map(([name, value]) => [
      name,
      value.startsWith('data:') ? atob(value.split(',')[1]!) : value,
    ]),
  )
  const page = out.slice(map ? map.index + map[0].length : out.lastIndexOf('})()</script>') + 13)
  return { page, modules }
}

describe('a mini app’s page for a frame without an address', () => {
  it('holds its modules under names of their own, minified and circular ones too', async () => {
    const { page, modules } = await assembled(
      '<!doctype html><script type="module" crossorigin src="/assets/index.js"></script>',
      {
        'assets/index.js':
          'import{a}from"./vendor.js";import"./side.js";const l=()=>import(`./lazy.js`);console.log(import.meta.url,"./none.js")',
        'assets/vendor.js': 'import{b}from"./index.js";export const a=1',
        'assets/side.js': 'export{}',
        'assets/lazy.js': 'import React from "react";export default import.meta.resolve("/a.css")',
      },
    )
    expect(page).toContain('<script type="module">import "kettu-app:/assets/index.js"</script>')
    expect(Object.keys(modules).sort()).toEqual(
      ['index', 'lazy', 'side', 'vendor'].map((name) => `kettu-app:/assets/${name}.js`),
    )
    expect(modules['kettu-app:/assets/index.js']).toBe(
      'import{a}from"kettu-app:/assets/vendor.js";import"kettu-app:/assets/side.js";' +
        'const l=()=>import(`kettu-app:/assets/lazy.js`);' +
        'console.log((location.origin+"/assets/index.js"),"./none.js")',
    )
    expect(modules['kettu-app:/assets/vendor.js']).toContain('from"kettu-app:/assets/index.js"')
    expect(modules['kettu-app:/assets/lazy.js']).toBe(
      'import React from "react";export default (s=>/^\\.{0,2}\\//.test(s)?' +
        'new URL(s,(location.origin+"/assets/lazy.js")).href:import.meta.resolve(s))("/a.css")',
    )
  })

  it('holds its styles, scripts and pictures, and leaves what is not its own', async () => {
    const { page } = await assembled(
      '<!doctype html><head><link rel="stylesheet" href="a.css"><script defer src="b.js"></script>' +
        '<script src="https://unpkg.com/x.js"></script></head><body><img src="../p.png">' +
        '<img src="gone.png"></body>',
      {
        'ui/a.css': 'p{background:url(p.png)}',
        'ui/p.png': 'x',
        'ui/b.js': '"</script>"',
        'p.png': 'y',
      },
      '/ui/index.html',
    )
    expect(page).toContain('<style>p{background:url("data:image/png;base64,eA==")}</style>')
    expect(page).toContain('<img src="data:image/png;base64,eQ==">')
    expect(page).toContain('<script src="https://unpkg.com/x.js"></script>')
    expect(page).toContain('<img src="gone.png">')
    expect(page).toContain('<script>"<\\/script>"</script></body>')
  })

  it('keeps the import map it had', async () => {
    const { page, modules } = await assembled(
      '<script type="importmap">{"imports":{"react":"https://esm.sh/react","own":"./own.js"}}</script>' +
        '<script type="module">import "own"</script>',
      { 'own.js': 'export{}' },
    )
    expect(modules).toMatchObject({ react: 'https://esm.sh/react', own: 'kettu-app:/own.js' })
    expect(page).not.toContain('importmap')
  })
})

describe('what a mini app’s page says over its port', () => {
  it('is taken in its known shapes alone', () => {
    const fetch = { type: 'fetch', id: 1, url: '/a', method: 'get', headers: { accept: '*/*' } }
    expect(parseAppMessage(fetch)).toEqual({ ...fetch, method: 'GET' })
    for (const bad of [
      null,
      'fetch',
      { ...fetch, id: 'x' },
      { ...fetch, method: 'GET /\r\n' },
      { ...fetch, headers: { accept: 1 } },
      { ...fetch, body: 'text' },
      { type: 'socket', id: 1, url: '/', protocols: [1] },
      { type: 'open', id: 1 },
      { type: 'navigate', url: 1 },
    ]) {
      expect(parseAppMessage(bad)).toBeNull()
    }
  })
})
