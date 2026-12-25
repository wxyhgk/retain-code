// Draws the pieces of a snapshot's Markdown with the app's own renderers: code by Shiki, formulas by
// KaTeX as MathML, which needs no fonts or styles beside it, and diagrams by Mermaid as pictures.

import type { CodeHighlighterPlugin } from '@streamdown/code'
import katex from 'katex'
import type { ThemeMode } from '@shared/themes'
import { createCodePlugin } from '../markdown/code-plugin'
import { kettuCodeTheme } from '../markdown/kettu-code-theme'
import { mermaidThemeKey, requestMermaidPicture } from '../markdown/mermaid-render'
import { KATEX_OPTIONS } from '../markdown/tex-validate'
import { escapeHtml } from './markdown'
import { tokenValue } from './style'

/** A renderer that has not answered by then will not. */
const DRAW_MS = 15_000

type Highlighted = NonNullable<ReturnType<CodeHighlighterPlugin['highlight']>>

const themes: [ReturnType<typeof kettuCodeTheme>, ReturnType<typeof kettuCodeTheme>] = [
  kettuCodeTheme('light'),
  kettuCodeTheme('dark'),
]
const highlighter = createCodePlugin({ themes })

const soon = <T>(work: Promise<T>): Promise<T | null> =>
  Promise.race([
    work.catch(() => null),
    new Promise<null>((resolve) => setTimeout(() => resolve(null), DRAW_MS)),
  ])

/** The class of a token's color, which the code theme names by its role. */
function roleClass(style: unknown): string | null {
  const color = (style as Record<string, unknown> | undefined)?.color
  const role = typeof color === 'string' ? /^var\(--syntax-([a-z]+)\)$/.exec(color)?.[1] : null
  return role ? role[0]! : null
}

export async function drawCode(code: string, language: string): Promise<string> {
  const result = await soon(
    new Promise<Highlighted>((resolve) => {
      const options = { code, language: language as never, themes }
      const now = highlighter.highlight(options, resolve)
      if (now) resolve(now)
    }),
  )
  const inner = result
    ? result.tokens
        .map((line) => {
          // Neighbors of one color are one span, which halves the file of a long session.
          let html = ''
          let open: string | null = null
          for (const token of line) {
            const role = roleClass(token.htmlStyle ?? token)
            if (role !== open) {
              if (open) html += '</span>'
              if (role) html += `<span class="${role}">`
              open = role
            }
            html += escapeHtml(token.content)
          }
          return open ? `${html}</span>` : html
        })
        .join('\n')
    : escapeHtml(code)
  return `<pre><code>${inner}</code></pre>`
}

export function drawMath(tex: string, display: boolean): string {
  try {
    const math = katex.renderToString(tex, {
      ...KATEX_OPTIONS,
      output: 'mathml',
      displayMode: display,
    })
    return display ? `<div class="formula">${math}</div>` : math
  } catch {
    return `<code>${escapeHtml(tex)}</code>`
  }
}

function diagramVariables(mode: ThemeMode) {
  const value = (name: string): string => tokenValue(mode, name)
  const text = value('--text-primary')
  const node = value('--diagram-node-bg')
  const border = value('--diagram-node-border')
  const cluster = value('--diagram-cluster-bg')
  const edge = value('--diagram-edge')
  const label = value('--diagram-label-bg')
  return {
    darkMode: mode === 'dark',
    background: label,
    mainBkg: value('--diagram-primary-bg'),
    primaryColor: value('--diagram-primary-bg'),
    primaryBorderColor: value('--diagram-primary-border'),
    primaryTextColor: value('--diagram-primary-ink'),
    nodeBorder: value('--diagram-primary-border'),
    secondaryColor: node,
    secondaryBorderColor: border,
    secondaryTextColor: text,
    tertiaryColor: cluster,
    tertiaryBorderColor: border,
    tertiaryTextColor: text,
    clusterBkg: cluster,
    clusterBorder: border,
    textColor: text,
    titleColor: text,
    labelColor: text,
    labelBackground: label,
    edgeLabelBackground: label,
    lineColor: edge,
    arrowheadColor: edge,
    noteBkgColor: node,
    noteTextColor: text,
    noteBorderColor: border,
    gridColor: border,
    rowOdd: node,
    rowEven: cluster,
    fontFamily: 'system-ui, sans-serif',
    fontSize: '13px',
  }
}

const isPictureUrl = (url: string): boolean => /^data:image\/svg\+xml;[^"\s]+$/.test(url)

/**
 * The diagram as a picture in both modes, which runs nothing and loads nothing. One that Mermaid
 * cannot draw stays its source.
 */
export async function drawDiagram(code: string, name: string): Promise<string> {
  const urls: string[] = []
  for (const mode of ['light', 'dark'] as const) {
    const variables = diagramVariables(mode)
    const { promise } = requestMermaidPicture({
      code,
      variables,
      themeKey: mermaidThemeKey(variables),
    })
    const picture = await soon(promise)
    if (!picture || 'error' in picture || !isPictureUrl(picture.url)) return drawCode(code, '')
    urls.push(picture.url)
  }
  // Both are in the page and its style shows one: a browser keeps the choice of a <picture> when it
  // prints, which would put a dark reader's diagram on white paper.
  const alt = escapeHtml(name)
  const [light, dark] = urls.map((url) => escapeHtml(url))
  return (
    `<figure><img class="day" alt="${alt}" src="${light!}">` +
    `<img class="night" alt="${alt}" src="${dark!}"></figure>`
  )
}
