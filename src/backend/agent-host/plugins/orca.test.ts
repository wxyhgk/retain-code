import { describe, expect, it } from 'vitest'
import { parseEditors } from './manifest'
import { orcaEditorPage, orcaManifest, orcaModules, ORCA_GRAPH_LIMITS, orcaPage } from './orca'
import { readPackage, type PackageFile } from './package'

const file = (name: string, text: string | object): PackageFile => ({
  path: name,
  data: Buffer.from(typeof text === 'string' ? text : JSON.stringify(text)),
  mode: 0o644,
})

const ORCA = {
  manifestVersion: 2,
  id: 'xyz-viewer',
  name: 'XYZ 分子查看器',
  version: '0.1.0',
  description: 'Views molecules.',
  execution: 'sandboxed-ui',
  pluginApi: 1,
  contributes: {
    customEditors: [
      {
        id: 'xyz-viewer',
        title: 'XYZ 分子查看器',
        extensions: ['.xyz'],
        entry: 'editor/main.ts',
        frame: 'isolated',
        priority: 'default',
        contentKind: 'text',
      },
    ],
  },
  capabilities: [],
}

const reader =
  (files: Record<string, string>) =>
  (name: string): Buffer | undefined =>
    name in files ? Buffer.from(files[name]!) : undefined

describe('an Orca plugin package', () => {
  it('installs its custom editors as Orca editors of a Kettu plugin', () => {
    const { contents } = readPackage(
      [
        file('orca-plugin.json', {
          ...ORCA,
          contributes: { ...ORCA.contributes, panels: [{ id: 'side' }] },
          capabilities: ['workspace:read'],
        }),
        file('editor/main.ts', "import { frames } from './xyz'\nconst n: number = frames()\n"),
        file('editor/xyz.ts', 'export const frames = (): number => 1\n'),
      ],
      '0.3.0',
    )
    expect(contents.name).toBe('xyz-viewer')
    expect(contents.title).toBe('XYZ 分子查看器')
    expect(contents.permissions).toEqual(['files.editors'])
    expect(contents.editors).toEqual([
      {
        id: 'xyz-viewer',
        title: { en: 'XYZ 分子查看器' },
        extensions: ['.xyz'],
        filenames: [],
        entry: 'editor/main.ts',
        priority: 'default',
        content: 'text',
        runtime: 'orca',
      },
    ])
    expect(contents.warnings.some((text) => text.includes('panels'))).toBe(true)
    expect(contents.warnings.length).toBeGreaterThanOrEqual(2)
  })

  it('takes Kettu’s own manifest over Orca’s when it has both', () => {
    const { contents } = readPackage(
      [
        file('plugin.json', {
          $schema: 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json',
          name: 'kettu-own',
          version: '1.0.0',
        }),
        file('orca-plugin.json', ORCA),
      ],
      '0.3.0',
    )
    expect(contents.name).toBe('kettu-own')
    expect(contents.editors).toEqual([])
  })

  it('is refused when an editor’s module reaches out of the package', () => {
    expect(() =>
      readPackage(
        [file('orca-plugin.json', ORCA), file('editor/main.ts', "import '../../outside.js'\n")],
        '0.3.0',
      ),
    ).toThrow(/outside\.js/)
  })

  it('is refused when it is no sandboxed UI plugin or has no custom editor', () => {
    expect(() => orcaManifest(JSON.stringify({ ...ORCA, execution: 'node' }))).toThrow(/node/)
    expect(() => orcaManifest(JSON.stringify({ ...ORCA, contributes: {} }))).toThrow()
    expect(() => orcaManifest(JSON.stringify({ ...ORCA, id: '../evil' }))).toThrow()
    expect(() => orcaManifest('{')).toThrow()
  })
})

describe('the modules of an Orca editor', () => {
  it('follows relative imports, strips types and names every module in the graph', () => {
    const graph = orcaModules(
      'editor/main.ts',
      reader({
        'editor/main.ts': [
          "import type { Viewer } from '../vendor/lib.mjs'",
          "import { start } from './sync'",
          "import { parse } from './xyz.js'",
          "export * from '../vendor/lib.mjs'",
          'const later = () => import("./lazy")',
          'const dynamic = (name: string) => import(name)',
          'const url: string = import.meta.url',
          'start(parse as unknown as Viewer)',
        ].join('\n'),
        'editor/sync.ts': 'export const start = (value: unknown): void => void value\n',
        'editor/xyz.ts': 'export function parse(text: string): string[] { return [text] }\n',
        'editor/lazy/index.ts': 'export default 1\n',
        'vendor/lib.mjs': 'export const lib = 1\n',
        'vendor/lib.d.mts': 'export type Viewer = unknown\n',
      }),
    )
    expect(graph.entry).toBe('kettu-plugin:/editor/main.ts')
    expect(Object.keys(graph.modules).sort()).toEqual([
      'kettu-plugin:/editor/lazy/index.ts',
      'kettu-plugin:/editor/main.ts',
      'kettu-plugin:/editor/sync.ts',
      'kettu-plugin:/editor/xyz.ts',
      'kettu-plugin:/vendor/lib.mjs',
    ])
    const main = graph.modules['kettu-plugin:/editor/main.ts']!
    expect(main).toContain("from 'kettu-plugin:/editor/sync.ts'")
    expect(main).toContain("from 'kettu-plugin:/editor/xyz.ts'")
    expect(main).toContain("export * from 'kettu-plugin:/vendor/lib.mjs'")
    expect(main).toContain('import("kettu-plugin:/editor/lazy/index.ts")')
    // An import named as it runs can only reach the graph's names, and the page is offline.
    expect(main).toContain('import(name)')
    expect(main).toContain('import.meta.url')
    expect(main).not.toMatch(/: string|import type/)
  })

  it.each([
    ['a package name', "import 'lodash'"],
    ['a URL', "import 'https://example.com/lib.js'"],
    ['a data URL', "import 'data:text/javascript,1'"],
    ['an absolute path', "import '/etc/passwd.js'"],
    ['a path out of the package', "import '../../../outside.js'"],
    ['a file that is not there', "import './gone'"],
    ['a file that is no module', "import './data.json'"],
    ['an import with attributes', "import data from './data.json' with { type: 'json' }"],
    ['a dynamic import out of the package', "import('../../outside.js')"],
  ])('refuses an import of %s', (_, source) => {
    expect(() =>
      orcaModules(
        'editor/main.js',
        reader({ 'editor/main.js': source, 'editor/data.json': '{}', 'outside.js': '' }),
      ),
    ).toThrow()
  })

  it('refuses an entry that is not in the package, and a graph past its limit', () => {
    expect(() => orcaModules('editor/main.ts', reader({}))).toThrow()
    const big = 'x'.repeat(ORCA_GRAPH_LIMITS.bytes / 2 + 1)
    expect(() =>
      orcaModules('a.js', reader({ 'a.js': `import './b.js'\n//${big}`, 'b.js': `//${big}` })),
    ).toThrow()
  })

  it('keeps a module’s text from closing the page’s script', () => {
    const page = orcaPage(
      { entry: 'main.js', extensions: ['.xyz'] },
      reader({ 'main.js': 'document.body.innerHTML = "</script><script>alert(1)</script>"' }),
    )
    const scripts = page.match(/<script>/g) ?? []
    expect(scripts).toHaveLength(2)
    expect(page.match(/<\/script>/gi)).toHaveLength(2)
    expect(orcaEditorPage({ entry: 'x', modules: {} }, { extensions: [] })).toContain('window.orca')
  })
})

describe('an editor in a manifest', () => {
  const editor = (extra: Record<string, unknown>) =>
    parseEditors(
      [{ id: 'one', title: 'One', extensions: ['.one'], entry: './page.html', ...extra }],
      'editors',
      [],
    )

  it('is a page of HTML unless it names the Orca runtime, whose entry is a module', () => {
    expect(editor({})[0]).not.toHaveProperty('runtime')
    expect(editor({ runtime: 'orca', entry: './editor/main.ts' })[0]).toMatchObject({
      runtime: 'orca',
      entry: 'editor/main.ts',
    })
    expect(() => editor({ entry: './main.ts' })).toThrow()
    expect(() => editor({ runtime: 'orca' })).toThrow()
    expect(() => editor({ runtime: 'node', entry: './main.js' })).toThrow()
  })
})
