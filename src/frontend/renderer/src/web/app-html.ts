// Makes a mini app's page one document for the web client's frame, which has no address its files
// could load from: style sheets, scripts and media go inside, and its modules into an import map.

import { eachStartTag, type SourceAttribute } from '@shared/artifact-source'
import { withAppShim } from './app-shim-html'
import { inlineCss, resolveArtifactPath, toDataUrl } from '@shared/inline-html'

/** A file of the app by its path from the app's origin, without the first slash. */
export type ReadAppFile = (path: string) => Promise<{ bytes: Uint8Array; type: string } | null>

/** Media past this size stay out of the document; its page loads them once it runs. */
const INLINE_BYTES = 1024 * 1024
/** All modules of a page together. */
const MODULES_BYTES = 48 * 1024 * 1024

const MODULE_SCHEME = 'kettu-app:'

/** Any path may be a file; reading it tells. */
const ANY = { has: () => true } as unknown as ReadonlySet<string>

// `from"./a.js"`, `import"./a.js"` and `import("./a.js")`, minified or not: minifiers quote the
// last with backticks too.
const SPECIFIER =
  /(\bfrom\s*|\bimport\s*\(\s*(?:\/\*[^*]*\*\/\s*)?|\bimport\s*)(["'`])((?:\.{0,2}\/)[^"'`$\\\n]+)\2/g

/** A style sheet with the sheets and media it names inside. */
export async function appStyle(path: string, read: ReadAppFile): Promise<string | null> {
  const files = reader(read)
  const css = await files.text(path)
  return css === null ? null : inlineCss(css, path, files.sources, new Set([path]))
}

function reader(read: ReadAppFile): {
  text(path: string): Promise<string | null>
  url(path: string): Promise<string | null>
  sources: Parameters<typeof inlineCss>[2]
} {
  const held = new Map<string, ReturnType<ReadAppFile>>()
  const file = (path: string): ReturnType<ReadAppFile> => {
    let found = held.get(path)
    if (!found) held.set(path, (found = read(path)))
    return found
  }
  const text = async (path: string): Promise<string | null> => {
    const found = await file(path)
    return found && new TextDecoder().decode(found.bytes)
  }
  const url = async (path: string): Promise<string | null> => {
    const found = await file(path)
    if (!found || found.bytes.byteLength > INLINE_BYTES) return null
    return toDataUrl(found.bytes, found.type)
  }
  return { text, url, sources: { files: ANY, readText: text, readDataUrl: url } }
}

const dirOf = (path: string): string => path.slice(0, path.lastIndexOf('/') + 1)

/**
 * The document of the app's page at `url`. Each of its modules, also those it imports only later,
 * is in its import map under a name of its own, so two that import each other work.
 */
export async function assembleAppPage(
  html: string,
  url: string,
  read: ReadAppFile,
): Promise<string> {
  const path = decodeURIComponent(url.split('?')[0]!).slice(1)
  const base = dirOf(path)
  const files = reader(read)
  const modules = new Map<string, string>()
  let moduleBytes = 0

  /** The code with each import of the app's own files under its name in the map. */
  const linked = async (code: string, from: string): Promise<string> => {
    const found = new Map<string, string>()
    for (const match of code.matchAll(SPECIFIER)) {
      const target = resolveArtifactPath(dirOf(from), match[3]!, ANY)
      if (target && (await module(target))) found.set(match[3]!, target)
    }
    return code
      .replace(SPECIFIER, (whole, before: string, quote: string, specifier: string) => {
        const target = found.get(specifier)
        return target ? `${before}${quote}${moduleName(target)}${quote}` : whole
      })
      .replace(/\bimport\.meta\.(url|resolve)\b/g, (_, name: string) => {
        const url = `(location.origin+${JSON.stringify(`/${from}`)})`
        // Vite's preloading asks it for the app's files, which a module in a data: URL cannot tell.
        return name === 'url'
          ? url
          : `(s=>/^\\.{0,2}\\//.test(s)?new URL(s,${url}).href:import.meta.resolve(s))`
      })
  }
  const module = async (file: string): Promise<boolean> => {
    if (modules.has(file)) return true
    const code = await files.text(file)
    // A page in answer to a path with no file, as a router's are, is no module.
    if (code === null || /^\s*<!doctype/i.test(code)) return false
    moduleBytes += code.length
    if (moduleBytes > MODULES_BYTES) throw new Error('The app is too large for the web client')
    modules.set(file, '')
    const data = new TextEncoder().encode(await linked(code, file))
    modules.set(file, toDataUrl(data, 'text/javascript;charset=utf-8'))
    return true
  }

  const edits: { start: number; end: number; text: string }[] = []
  const deferred: string[] = []
  const imports: Record<string, string> = {}
  let importMap: Record<string, unknown> = {}
  const tags: { name: string; start: number; end: number; attributes: SourceAttribute[] }[] = []
  eachStartTag(html, (tag) => {
    tags.push(tag)
  })
  let skipTo = 0
  for (const tag of tags) {
    if (tag.start < skipTo) continue
    const attribute = (name: string): string | null | undefined =>
      tag.attributes.find((a) => a.name === name)?.value
    const kept = (...without: string[]): string =>
      tag.attributes
        .filter((a) => !without.includes(a.name))
        .map((a) => (a.value === null ? ` ${a.name}` : ` ${a.name}="${escapeValue(a.value)}"`))
        .join('')
    const closed = (): { from: number; to: number } => {
      const close = new RegExp(`</${tag.name}(?=[\\s/>])[^>]*>`, 'gi')
      close.lastIndex = tag.end
      const match = close.exec(html)
      const from = match?.index ?? html.length
      return { from, to: match ? from + match[0].length : html.length }
    }
    if (tag.name === 'link') {
      const rel = attribute('rel')?.toLowerCase() ?? ''
      const target = resolveArtifactPath(base, attribute('href') ?? '', ANY)
      if (!target) continue
      let text: string | null = ''
      if (rel.split(/\s+/).includes('stylesheet')) {
        const css = await files.text(target)
        text =
          css === null
            ? null
            : `<style${kept('rel', 'href', 'as', 'crossorigin', 'integrity')}>${(
                await inlineCss(css, target, files.sources, new Set([target]))
              ).replace(/<\/style/gi, '<\\/style')}</style>`
      }
      // Preloads and icons do nothing in this frame.
      if (text !== null) edits.push({ start: tag.start, end: tag.end, text })
    } else if (tag.name === 'style') {
      const { from, to } = closed()
      const css = await inlineCss(html.slice(tag.end, from), path, files.sources)
      edits.push({ start: tag.end, end: from, text: css.replace(/<\/style/gi, '<\\/style') })
      skipTo = to
    } else if (tag.name === 'script') {
      const { from, to } = closed()
      skipTo = to
      const type = attribute('type')?.trim().toLowerCase() ?? ''
      const src = attribute('src')
      if (type === 'importmap') {
        try {
          importMap = JSON.parse(html.slice(tag.end, from)) as Record<string, unknown>
        } catch {
          // The browser would not take it either.
        }
        edits.push({ start: tag.start, end: to, text: '' })
        continue
      }
      const target = src ? resolveArtifactPath(base, src, ANY) : null
      if (type === 'module') {
        if (target && (await module(target))) {
          const text = `<script type="module"${kept('src', 'type', 'crossorigin', 'integrity')}>import ${JSON.stringify(moduleName(target))}</script>`
          edits.push({ start: tag.start, end: to, text })
        } else if (!src) {
          const code = await linked(html.slice(tag.end, from), path)
          edits.push({ start: tag.end, end: from, text: escapeScript(code) })
        }
        continue
      }
      if (!target || (type !== '' && !/^(?:text|application)\/(?:java|ecma)script$/.test(type))) {
        continue
      }
      const code = await files.text(target)
      if (code === null) continue
      const defer = attribute('defer') !== undefined
      const attributes = kept('src', 'defer', 'async', 'crossorigin', 'integrity')
      const text = `<script${attributes}>${escapeScript(code)}</script>`
      edits.push({ start: tag.start, end: to, text: defer ? '' : text })
      if (defer) deferred.push(text)
    } else {
      for (const { name, value, start, end } of tag.attributes) {
        if (value === null) continue
        if (name === 'style' && value.includes('url(')) {
          const css = await inlineCss(value, path, files.sources)
          edits.push({ start, end, text: `style="${escapeValue(css)}"` })
        } else if (
          (name === 'src' && /^(?:img|source|video|audio|track|input)$/.test(tag.name)) ||
          (name === 'poster' && tag.name === 'video') ||
          (/^(?:xlink:)?href$/.test(name) && tag.name === 'image')
        ) {
          const target = resolveArtifactPath(base, value, ANY)
          const data = target && (await files.url(target))
          if (data) edits.push({ start, end, text: `${name}="${data}"` })
        }
      }
    }
  }

  let out = ''
  let at = 0
  for (const edit of edits) {
    out += html.slice(at, edit.start) + edit.text
    at = edit.end
  }
  out += html.slice(at)
  if (deferred.length > 0) {
    const end = out.search(/<\/body\s*>(?![\s\S]*<\/body\s*>)/i)
    out = end < 0 ? out + deferred.join('') : out.slice(0, end) + deferred.join('') + out.slice(end)
  }
  // The app's own map may name its files too.
  for (const [name, value] of Object.entries((importMap.imports ?? {}) as Record<string, string>)) {
    const target = resolveArtifactPath(base, String(value), ANY)
    if (target && (await module(target))) imports[name] = moduleName(target)
    else imports[name] = value
  }
  for (const [file, data] of modules) imports[moduleName(file)] = data
  if (Object.keys(imports).length > 0) {
    const map = JSON.stringify({ ...importMap, imports }).replace(/</g, '\\u003c')
    const start = /^(?:\s|<!--[\s\S]*?-->)*<!doctype[^>]*>/i.exec(out)?.[0].length ?? 0
    out = `${out.slice(0, start)}<script type="importmap">${map}</script>${out.slice(start)}`
  }
  return withAppShim(out, { virtual: true, url })
}

const moduleName = (path: string): string =>
  `${MODULE_SCHEME}/${path.split('/').map(encodeURIComponent).join('/')}`

const escapeValue = (value: string): string => value.replace(/&/g, '&amp;').replace(/"/g, '&quot;')

const escapeScript = (code: string): string =>
  code.replace(/<\/script/gi, '<\\/script').replace(/<!--/g, '<\\!--')
