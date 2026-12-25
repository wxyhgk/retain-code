// A reply's Markdown as plain HTML for a snapshot. The app's own plugins read the text, and what is
// written is only what is listed here: a tag or an attribute that is not is left out, and there is
// no other way for a message's own HTML into the file. Code, formulas and diagrams come out as
// pieces, which are drawn after.

import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { defaultRehypePlugins, Streamdown, type StreamdownProps } from 'streamdown'
import { githubAlerts } from '../markdown/github-alerts'
import { githubRefs } from '../markdown/github-refs'
import { localImages } from '../markdown/local-images'
import { localLinks } from '../markdown/local-links'
import { preprocessMarkdown } from '../markdown/preprocess'
import { remarkPlugins } from '../markdown/remark'
import { validateDisplayTex } from '../markdown/tex-validate'

interface HastNode {
  type: string
  tagName?: string
  value?: string
  properties?: Record<string, unknown>
  children?: HastNode[]
}

/** Finished HTML, or something still to be drawn. */
export type Piece =
  | string
  | { type: 'code'; code: string; language: string }
  | { type: 'math'; tex: string; display: boolean }
  | { type: 'picture'; name: string }

type RehypePlugins = NonNullable<StreamdownProps['rehypePlugins']>

const ESCAPES: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
}

/** Text for the file, in an element or in a quoted attribute alike. */
export const escapeHtml = (text: string): string =>
  text.replace(/[&<>"']/g, (char) => ESCAPES[char]!)

const TAGS = new Set(
  (
    'p br hr h1 h2 h3 h4 h5 h6 ul ol li blockquote table thead tbody tfoot tr th td strong em b i u ' +
    's del ins sub sup kbd mark small code details summary dl dt dd abbr cite q samp var div span'
  ).split(' '),
)
const EMPTY_TAGS = new Set(['br', 'hr'])
/** Elements whose text is no text of the message. */
const DROPPED = new Set(
  (
    'script style iframe object embed template noscript title textarea select svg math video audio ' +
    'canvas head frame frameset noembed noframes xmp plaintext portal'
  ).split(' '),
)
const ALIGNS = new Set(['left', 'right', 'center'])
/** Deeper than any text, and well within the stack. */
const MAX_DEPTH = 200

/** The address of a link that leads out of the file; null for every other. */
export function outsideLink(href: unknown): string | null {
  if (typeof href !== 'string' || !/^(?:https?|mailto):/i.test(href)) return null
  const url = URL.parse(href)
  return url && ['http:', 'https:', 'mailto:'].includes(url.protocol) ? url.href : null
}

function textOf(node: HastNode): string {
  return node.value ?? (node.children ?? []).map(textOf).join('')
}

const classesOf = ({ properties }: HastNode): string[] => {
  const name = properties?.className
  return (Array.isArray(name) ? name : [name]).filter((one) => typeof one === 'string')
}

function attributes({ tagName, properties = {} }: HastNode): string {
  const wanted: Record<string, unknown> = {}
  if (tagName === 'td' || tagName === 'th') {
    const { align, colSpan, rowSpan } = properties
    if (ALIGNS.has(align as string)) wanted.align = align
    for (const [name, value] of Object.entries({ colspan: colSpan, rowspan: rowSpan })) {
      if (Number.isInteger(Number(value)) && Number(value) > 1) wanted[name] = Number(value)
    }
  } else if (tagName === 'ol' && Number.isInteger(properties.start)) {
    wanted.start = properties.start
  } else if (tagName === 'details' && properties.open !== undefined && properties.open !== false) {
    wanted.open = ''
  }
  return Object.entries(wanted)
    .map(([name, value]) => ` ${name}="${escapeHtml(String(value))}"`)
    .join('')
}

class Writer {
  readonly pieces: Piece[] = []

  private add(html: string): void {
    const last = this.pieces.length - 1
    if (typeof this.pieces[last] === 'string') this.pieces[last] += html
    else this.pieces.push(html)
  }

  private all(nodes: readonly HastNode[] | undefined, depth: number): void {
    for (const node of nodes ?? []) this.write(node, depth + 1)
  }

  write(node: HastNode, depth = 0): void {
    // A piece of HTML nobody parsed is text, as any other.
    if (node.type === 'text' || node.type === 'raw') return this.add(escapeHtml(node.value ?? ''))
    if (depth > MAX_DEPTH) return this.add(escapeHtml(textOf(node)))
    if (node.type === 'root') return this.all(node.children, depth)
    if (node.type !== 'element') return
    const tag = node.tagName!.toLowerCase()
    if (DROPPED.has(tag)) return
    const { properties = {}, children } = node
    if (tag === 'pre') return this.block(node)
    if (tag === 'img') {
      const { alt } = properties
      return void this.pieces.push({ type: 'picture', name: typeof alt === 'string' ? alt : '' })
    }
    if (tag === 'input') {
      if (properties.type !== 'checkbox') return
      return this.add(properties.checked ? '\u2611' : '\u2610')
    }
    if (tag === 'code' && classesOf(node).includes('language-math')) {
      const display = classesOf(node).includes('math-display')
      return void this.pieces.push({ type: 'math', tex: textOf(node), display })
    }
    if (tag === 'a') {
      const href = outsideLink(properties.href)
      if (href === null) return this.all(children, depth)
      this.add(`<a href="${escapeHtml(href)}" target="_blank" rel="noopener noreferrer nofollow">`)
      this.all(children, depth)
      return this.add('</a>')
    }
    if (!TAGS.has(tag)) return this.all(children, depth)
    // A table wider than the page scrolls on its own.
    if (tag === 'table') this.add('<div class="wide">')
    this.add(`<${tag}${attributes(node)}>`)
    if (EMPTY_TAGS.has(tag)) return
    const alert = tag === 'blockquote' ? properties.dataAlert : undefined
    if (typeof alert === 'string') {
      this.add(`<p><strong>${escapeHtml(alert[0]!.toUpperCase() + alert.slice(1))}</strong></p>`)
    }
    this.all(children, depth)
    this.add(`</${tag}>`)
    if (tag === 'table') this.add('</div>')
  }

  private block(node: HastNode): void {
    const code = node.children?.find((child) => child.tagName === 'code') ?? node
    const classes = classesOf(code)
    if (classes.includes('math-display') || classes.includes('language-math')) {
      return void this.pieces.push({ type: 'math', tex: textOf(code).trim(), display: true })
    }
    const named = classes.find((name) => name.startsWith('language-'))
    this.pieces.push({
      type: 'code',
      code: textOf(code).replace(/\n$/, ''),
      language: named?.slice('language-'.length).toLowerCase() ?? '',
    })
  }
}

// Streamdown keeps a pipeline by the names of its plugins, so the plugin itself is always the same
// one and leaves what it read here; the drawing is synchronous, so there is one at a time.
let written: HastNode | null = null
function keepTree() {
  return (tree: HastNode): void => {
    written = { ...tree }
    tree.children = []
  }
}

const NO_USE = new Set<unknown>([localLinks, localImages, githubRefs])
const READ = remarkPlugins.filter((plugin) => !NO_USE.has(plugin))
const REPLY: RehypePlugins = [defaultRehypePlugins.raw!, githubAlerts, keepTree]
/** What a person wrote is shown as they wrote it, tags and all. */
const MESSAGE: RehypePlugins = [githubAlerts, keepTree]

export function markdownPieces(markdown: string, from: 'reply' | 'message'): Piece[] {
  written = null
  const writer = new Writer()
  try {
    const { output } = preprocessMarkdown(markdown, false, undefined, false, validateDisplayTex)
    renderToStaticMarkup(
      createElement(Streamdown, {
        mode: 'static',
        controls: false,
        remarkPlugins: READ,
        rehypePlugins: from === 'reply' ? REPLY : MESSAGE,
        children: output,
      }),
    )
    // Set by the plugin while the markup is made.
    const tree = written as HastNode | null
    if (!tree) throw new Error('Nothing was read')
    writer.write({ ...tree, type: 'root' })
    return writer.pieces
  } catch {
    // A text the parser cannot take is still what was said.
    return [`<p class="plain">${escapeHtml(markdown)}</p>`]
  } finally {
    written = null
  }
}
