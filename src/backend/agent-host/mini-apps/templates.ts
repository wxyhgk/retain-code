// What a new app starts from: a page that already keeps a value, or the same as a React project.
// The React one names the packages it needs and the command that fetches them; nothing is fetched
// before the user runs it, as the packaged app has no build tools of its own to lend.

import { APP_MANIFEST, type AppManifest } from '@shared/mini-apps'

export type AppTemplate = 'page' | 'react'

const STYLE = `:root {
  color-scheme: light dark;
  font: 15px/1.5 system-ui, sans-serif;
}
body {
  margin: 0;
  min-height: 100vh;
  display: grid;
  place-items: center;
}
main {
  text-align: center;
}
button {
  font: inherit;
  padding: 0.4em 1.2em;
}
output {
  display: block;
  font-size: 3rem;
}
`

const escapeHtml = (text: string): string =>
  text.replace(/[&<>"]/g, (char) => `&#${char.charCodeAt(0)};`)

function page(name: string): Record<string, string> {
  return {
    'index.html': `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>${escapeHtml(name)}</title>
    <style>
${STYLE.trimEnd().replace(/^/gm, '      ')}
    </style>
  </head>
  <body>
    <main>
      <h1>${escapeHtml(name)}</h1>
      <output id="count">0</output>
      <button id="add">Add one</button>
      <p id="note"></p>
    </main>
    <script type="module">
      const count = document.getElementById('count')
      const note = document.getElementById('note')
      // Null where Kettu does not answer, as when the file is opened in a browser.
      const data = await globalThis.kettu?.use('data')
      let value = 0
      let saving = 0

      async function load() {
        value = (await data?.get('counter'))?.count ?? 0
        count.textContent = value
      }

      document.getElementById('add').addEventListener('click', async () => {
        value += 1
        count.textContent = value
        saving += 1
        try {
          await data?.set('counter', { count: value })
          note.textContent = data ? 'Saved' : 'Not saved outside RetainCode'
        } catch (error) {
          // Another window wrote it first: show what it saved.
          if (error.code === 'conflict') await load()
          note.textContent = error.message
        } finally {
          saving -= 1
        }
      })

      await load()
      // Its own writes come back here too, which say nothing new.
      data?.watch(() => saving === 0 && void load())
    </script>
  </body>
</html>
`,
  }
}

const json = (value: unknown): string => `${JSON.stringify(value, null, 2)}\n`

function react(id: string, name: string): Record<string, string> {
  return {
    'package.json': json({
      name: id,
      private: true,
      type: 'module',
      scripts: { dev: 'vite', build: 'vite build', typecheck: 'tsc --noEmit' },
      dependencies: { react: '^19.0.0', 'react-dom': '^19.0.0' },
      devDependencies: {
        '@types/react': '^19.0.0',
        '@types/react-dom': '^19.0.0',
        '@vitejs/plugin-react': '^6.0.0',
        typescript: '^6.0.0',
        vite: '^8.0.0',
      },
    }),
    'vite.config.ts': `import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

export default defineConfig({ plugins: [react()] })
`,
    'tsconfig.json': json({
      compilerOptions: {
        target: 'ES2022',
        lib: ['ES2022', 'DOM', 'DOM.Iterable'],
        module: 'ESNext',
        moduleResolution: 'bundler',
        jsx: 'react-jsx',
        strict: true,
        noEmit: true,
        skipLibCheck: true,
        types: ['vite/client'],
      },
      include: ['src'],
    }),
    '.gitignore': 'node_modules\ndist\n',
    'index.html': `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>${escapeHtml(name)}</title>
  </head>
  <body>
    <div id="root"></div>
    <script type="module" src="/src/main.tsx"></script>
  </body>
</html>
`,
    'src/main.tsx': `import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { App } from './App'
import './style.css'

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
)
`,
    'src/style.css': STYLE,
    'src/kettu.ts': `// What RetainCode answers for this app's pages; null where it does not, as in a browser of its own.
export interface Data {
  get(name: string): Promise<unknown>
  set(name: string, value: unknown): Promise<{ revision: number }>
  delete(name: string): Promise<void>
  watch(onChange: (change: { name: string; revision: number }) => void): () => void
}

declare global {
  interface Window {
    kettu?: { use(name: string): Promise<unknown> }
  }
}

export const data = (window.kettu?.use('data') ?? Promise.resolve(null)) as Promise<Data | null>
`,
    'src/App.tsx': `import { useEffect, useState } from 'react'
import { data } from './kettu'

export function App() {
  const [count, setCount] = useState(0)
  const [note, setNote] = useState('')

  async function load() {
    const saved = (await (await data)?.get('counter')) as { count: number } | null | undefined
    setCount(saved?.count ?? 0)
  }

  useEffect(() => {
    let gone = false
    let stop: (() => void) | undefined
    void load()
    void data.then((store) => {
      if (!gone) stop = store?.watch(() => void load())
    })
    return () => {
      gone = true
      stop?.()
    }
  }, [])

  async function add() {
    setCount(count + 1)
    try {
      const saved = await (await data)?.set('counter', { count: count + 1 })
      setNote(saved ? 'Saved' : 'Not saved outside RetainCode')
    } catch (error) {
      // Another window wrote it first: show what it saved.
      await load()
      setNote((error as Error).message)
    }
  }

  return (
    <main>
      <h1>${name.replace(/[&<>{}"]/g, (char) => `&#${char.charCodeAt(0)};`)}</h1>
      <output>{count}</output>
      <button onClick={() => void add()}>Add one</button>
      <p>{note}</p>
    </main>
  )
}
`,
  }
}

/** The files of a new app by their paths, its manifest among them. */
export function templateFiles(
  template: AppTemplate,
  { id, name, description }: { id: string; name: string; description?: string },
): Record<string, string> {
  const manifest: AppManifest = {
    name,
    ...(description ? { description } : {}),
    ...(template === 'page' ? { entry: 'index.html' } : {}),
    permissions: [],
    ...(template === 'react'
      ? {
          dev: {
            command: [
              'npm',
              'run',
              'dev',
              '--',
              '--host',
              '127.0.0.1',
              '--port',
              '{port}',
              '--strictPort',
              '--base',
              '{base}',
            ],
            install: ['npm', 'install', '--ignore-scripts', '--no-audit', '--no-fund'],
          },
        }
      : {}),
    controls: [
      {
        path: 'counter',
        description: 'The count the app shows.',
        source: { type: 'data', document: 'counter' },
        kind: 'value',
        writable: true,
        schema: {
          type: 'object',
          properties: { count: { type: 'integer' } },
          required: ['count'],
          additionalProperties: false,
        },
      },
    ],
  }
  return {
    [APP_MANIFEST]: json(manifest),
    ...(template === 'react' ? react(id, name) : page(name)),
  }
}
