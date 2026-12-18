// What a selection over the thread copies as: the Markdown it was written in as plain text, and
// clean HTML with MathML formulas beside it. The browser's own copy writes every formula twice,
// as its MathML and as KaTeX's drawing.

// After T3 Code's markdown-clipboard (MIT), Copyright (c) 2026 T3 Tools Inc.,
// https://github.com/pingdotgg/t3code.

import { useEffect, type RefObject } from 'react'
import { blockSource, type BlockSource } from './markdown/block-source'

export interface CopyPayload {
  text: string
  html: string
}

const INLINE_FORMULA = '[data-math-inline]:not([hidden]), code[data-math-error]'
const FORMULA = `${INLINE_FORMULA}, [data-math-block]`
const FRAME = '[data-block-frame]'
const WHOLE = `${FORMULA}, ${FRAME}, table, pre`

// Controls and labels around the words, and what is drawn for the eye or for a screen reader only.
const LEFT_OUT = [
  'button:not([data-file-ref])',
  'svg, script, style, input, select, textarea',
  '[hidden], [aria-hidden="true"], .sr-only',
  '.block-frame-header, .block-frame-tools, .block-frame-fold',
  '[data-streamdown="code-block-header"], [data-table-tools]',
  '.ks-user-code__header, .ks-ref-page__dock, [data-alert-title]',
].join(', ')

const BLOCK =
  'address, article, aside, blockquote, details, div, dl, dt, dd, figure, figcaption, footer, ' +
  'h1, h2, h3, h4, h5, h6, header, hr, li, main, ol, p, pre, section, summary, table, ul'

const USER_MESSAGE = '.ks-user__bubble'
const REGION = `[data-agent-message], ${USER_MESSAGE}, [data-selectable]`
const EDITABLE = 'input, textarea, [contenteditable]:not([contenteditable="false"])'

const elementOf = (node: Node): Element | null =>
  node instanceof Element ? node : node.parentElement

const inRange = (node: Node, range: Range | null): boolean => !range || range.intersectsNode(node)

/** The part of a text node inside `range`. */
function sliceOf(node: Text, range: Range | null): string {
  if (!range) return node.data
  const from = node === range.startContainer ? range.startOffset : 0
  const to = node === range.endContainer ? range.endOffset : node.data.length
  return node.data.slice(from, to)
}

/**
 * The range from its first word or picture to its last, so that a selection that runs on to the
 * start of the next block, as a triple click makes, does not count what it only touches.
 */
function tighten(range: Range): Range | null {
  const walker = document.createTreeWalker(
    range.commonAncestorContainer,
    NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT,
  )
  const tight = range.cloneRange()
  let found = false
  for (let node: Node | null = walker.currentNode; node; node = walker.nextNode()) {
    if (!range.intersectsNode(node)) continue
    if (node instanceof Text) {
      const text = sliceOf(node, range)
      if (!text.trim()) continue
      const from = node === range.startContainer ? range.startOffset : 0
      if (!found) tight.setStart(node, from + text.search(/\S/))
      tight.setEnd(node, from + text.trimEnd().length)
      found = true
    } else if (node instanceof HTMLImageElement && !node.matches('[aria-hidden="true"]')) {
      if (!found) tight.setStartBefore(node)
      tight.setEndAfter(node)
      found = true
    }
  }
  return found ? tight : null
}

/** Grows the range over a formula that it starts or ends in. */
function wholeFormulas(range: Range): Range {
  const whole = range.cloneRange()
  const first = elementOf(range.startContainer)?.closest(FORMULA)
  const last = elementOf(range.endContainer)?.closest(FORMULA)
  if (first) whole.setStartBefore(first)
  if (last) whole.setEndAfter(last)
  return whole
}

function covers(range: Range | null, element: Element): boolean {
  if (!range) return true
  const rest = document.createRange()
  rest.selectNodeContents(element)
  const { startContainer, startOffset, endContainer, endOffset } = range
  if (element.contains(startContainer)) {
    rest.setEnd(startContainer, startOffset)
    if (rest.toString().trim()) return false
    rest.selectNodeContents(element)
  }
  if (element.contains(endContainer)) {
    rest.setStart(endContainer, endOffset)
    if (rest.toString().trim()) return false
  }
  return true
}

function texOf(formula: Element): string {
  const source =
    formula.querySelector('annotation[encoding="application/x-tex"]') ??
    (formula.matches('code') ? formula : formula.querySelector('code'))
  return source?.textContent?.trim() ?? ''
}

/** The selected lines of a `pre`. Highlighted code holds an element per line and no line breaks. */
function codeOf(pre: Element, range: Range | null): string {
  const code = pre.querySelector('code') ?? pre
  const words = (node: Node): string => {
    if (!inRange(node, range)) return ''
    if (node instanceof Text) return sliceOf(node, range)
    return [...node.childNodes].map(words).join('')
  }
  const highlighted = pre.closest('[data-streamdown="code-block"]') && code.children.length > 0
  if (!highlighted) return words(code).replace(/\n$/, '')
  return [...code.children]
    .filter((line) => inRange(line, range))
    .map((line) => words(line).replace(/\n$/, ''))
    .join('\n')
}

function fence(code: string, language: string): string {
  const longest = Math.max(0, ...[...code.matchAll(/`+/g)].map((run) => run[0].length))
  const ticks = '`'.repeat(Math.max(3, longest + 1))
  return `${ticks}${language}\n${code.replace(/\n$/, '')}\n${ticks}`
}

/** A frame's code where all of it is selected, or its lines that are. */
function frameCode(frame: Element, range: Range | null): BlockSource | null {
  const pre = frame.matches('pre') ? frame : frame.querySelector('pre')
  const source = blockSource(frame)
  if (source && (!pre || covers(range, pre))) return source
  if (!pre || !inRange(pre, range)) return null
  const language = pre.closest('[data-streamdown="code-block"]')?.getAttribute('data-language')
  return { code: codeOf(pre, range), language: language ?? '' }
}

interface Cell {
  element: Element | null
  label?: string
}

interface Grid {
  head: Cell[]
  rows: { cells: Cell[]; selected: boolean }[]
}

const cellsOf = (row: Element): Element[] =>
  [...row.children].filter((cell) => cell.matches('td, th'))

/**
 * A table's cells by the columns it was written with. A crowded table draws some of them as notes
 * below the row (markdown-table.tsx), which go back to their place here.
 */
function gridOf(table: Element, range: Range | null): Grid {
  const rows = [...table.querySelectorAll('tr')]
  const main = table.getAttribute('data-subrow-columns')?.split(',').map(Number)
  if (!main) {
    const headRow = rows.find((row) => row.closest('thead')) ?? rows[0]
    return {
      head: headRow ? cellsOf(headRow).map((element) => ({ element })) : [],
      rows: rows
        .filter((row) => row !== headRow)
        .map((row) => ({
          cells: cellsOf(row).map((element) => ({ element })),
          selected: inRange(row, range),
        })),
    }
  }
  const columnOf = (note: Element): number => Number(note.getAttribute('data-column'))
  const notes = [...table.querySelectorAll('[data-subrow-note]')]
  const width = Math.max(...main, ...notes.map(columnOf)) + 1
  const empty = (): Cell[] => Array.from({ length: width }, () => ({ element: null }))
  const head = empty()
  const headCells = cellsOf(table.querySelector('thead tr')!)
  main.forEach((column, at) => (head[column] = { element: headCells[at] ?? null }))
  for (const note of notes) {
    const label = note.querySelector('[data-subrow-label]')?.textContent ?? ''
    head[columnOf(note)] = { element: null, label }
  }
  return {
    head,
    rows: [...table.querySelectorAll('[data-table-row-group]')].map((group) => {
      const cells = empty()
      const row = cellsOf(group.querySelector('[data-subrow-main]')!)
      main.forEach((column, at) => (cells[column] = { element: row[at] ?? null }))
      for (const note of group.querySelectorAll('[data-subrow-note]')) {
        cells[columnOf(note)] = { element: note.querySelector('[data-subrow-text]') }
      }
      return { cells, selected: inRange(group, range) }
    }),
  }
}

/** A cell's words on one line, as Markdown or, for a sheet's cell, without its marks. */
function cellWords(cell: Cell, plain: boolean): string {
  const text = cell.element ? inlineOf(cell.element, null, plain) : (cell.label ?? '')
  return text.replace(/\s+/g, ' ').trim()
}

function tableMarkdown(table: Element, range: Range | null): string {
  const { head, rows } = gridOf(table, range)
  const line = (cells: string[]): string => `| ${cells.join(' | ')} |`
  const words = (cell: Cell): string => cellWords(cell, false).replace(/\|/g, '\\|')
  const rule = head.map(({ element }) => {
    const align = element instanceof HTMLElement ? element.style.textAlign : ''
    return align === 'right' ? '---:' : align === 'center' ? ':---:' : '---'
  })
  return [
    line(head.map(words)),
    line(rule),
    ...rows.filter((row) => row.selected).map((row) => line(row.cells.map(words))),
  ].join('\n')
}

function tableElement(table: Element, range: Range | null): HTMLTableElement {
  const { head, rows } = gridOf(table, range)
  const drawn = document.createElement('table')
  const add = (cells: Cell[], tag: 'th' | 'td'): void => {
    const row = document.createElement('tr')
    for (const cell of cells) {
      const element = document.createElement(tag)
      element.textContent = cellWords(cell, true)
      row.append(element)
    }
    drawn.append(row)
  }
  add(head, 'th')
  for (const row of rows) if (row.selected) add(row.cells, 'td')
  return drawn
}

/** `words` between marks, with the spaces at its ends outside them, where Markdown wants them. */
function marked(words: string, mark: string): string {
  const inner = words.trim()
  if (!inner) return words
  const at = words.indexOf(inner)
  return `${words.slice(0, at)}${mark}${inner}${mark}${words.slice(at + inner.length)}`
}

function codeSpan(words: string): string {
  if (!words) return ''
  const longest = Math.max(0, ...[...words.matchAll(/`+/g)].map((run) => run[0].length))
  const ticks = '`'.repeat(longest + 1)
  const pad = words.startsWith('`') || words.endsWith('`') ? ' ' : ''
  return `${ticks}${pad}${words}${pad}${ticks}`
}

const webAddress = (url: string | null): url is string => !!url && /^https?:/i.test(url)

function linkOf(link: Element, words: string): string {
  const href = link.getAttribute('href')
  const label = words.trim()
  if (!href || !label || !/^(https?|mailto):/i.test(href)) return words
  if (href === label || href === `${label}/` || href === `mailto:${label}`) return words
  return words.replace(label, () => `[${label}](${href})`)
}

/** The words of `parent` in `range` on one line of Markdown, or `plain`, without its marks. */
function inlineOf(parent: Node, range: Range | null, plain = false): string {
  let out = ''
  for (const node of parent.childNodes) {
    if (inRange(node, range)) out += inlineNode(node, range, plain, out.endsWith('\n'))
  }
  return out
}

function inlineNode(node: Node, range: Range | null, plain: boolean, lineStart: boolean): string {
  if (node instanceof Text) {
    const text = sliceOf(node, range)
    if (!/[\n\t]/.test(text)) return lineStart ? text.trimStart() : text
    const parent = node.parentElement
    if (parent && getComputedStyle(parent).whiteSpace.startsWith('pre')) return text
    const folded = text.replace(/\s+/g, ' ')
    return lineStart ? folded.trimStart() : folded
  }
  if (!(node instanceof Element)) return ''
  if (node.matches(LEFT_OUT)) return ''
  if (node.matches(FORMULA)) {
    const tex = texOf(node)
    return tex ? `$${tex}$` : ''
  }
  if (node.matches('[data-task-box]')) {
    return node.getAttribute('aria-checked') === 'true' ? '[x]' : '[ ]'
  }
  if (node instanceof HTMLBRElement) return '\n'
  if (node instanceof HTMLImageElement) {
    const src = node.getAttribute('src')
    return !plain && webAddress(src) ? `![${node.alt}](${src})` : node.alt
  }
  if (node.matches('code')) {
    const words = node.textContent && inlineOf(node, range, true)
    return plain ? words || '' : codeSpan(words || '')
  }
  const words = inlineOf(node, range, plain)
  if (plain) return words
  if (node.matches('strong, b, [data-streamdown="strong"]')) return marked(words, '**')
  if (node.matches('em, i')) return marked(words, '*')
  if (node.matches('del, s')) return marked(words, '~~')
  if (node.matches('a')) return linkOf(node, words)
  return words
}

interface Block {
  text: string
  /** A list item, which follows the one before it without a blank line. */
  item?: boolean
  /** A whole list, which follows the words of the item it is in without one. */
  list?: boolean
}

const joinBlocks = (blocks: readonly Block[]): string =>
  blocks.reduce(
    (text, block, at) =>
      at === 0
        ? block.text
        : `${text}${block.item && blocks[at - 1]!.item ? '\n' : '\n\n'}${block.text}`,
    '',
  )

const prefixed = (text: string, first: string, rest: string): string =>
  text
    .split('\n')
    .map((line, at) => (at === 0 ? first + line : line ? rest + line : rest.trimEnd()))
    .join('\n')

/** A list item under its own number, counted from where its list starts. */
function itemOf(item: Element, range: Range | null): string {
  const list = item.parentElement
  let mark = '- '
  if (list?.matches('ol')) {
    const start = Number.parseInt(list.getAttribute('start') ?? '1', 10) || 1
    const at = [...list.children].filter((child) => child.tagName === 'LI').indexOf(item)
    mark = `${start + at}. `
  }
  const blocks = blocksOf(item, range)
  if (blocks.length === 0) return ''
  const text = blocks.reduce(
    (all, block, at) =>
      at === 0 ? block.text : `${all}${block.list ? '\n' : '\n\n'}${block.text}`,
    '',
  )
  return prefixed(text, mark, ' '.repeat(mark.length))
}

function blockOf(element: Element, range: Range | null): Block[] {
  const one = (text: string): Block[] => (text ? [{ text }] : [])
  if (element.matches('[data-math-block]')) {
    const tex = texOf(element)
    return one(tex && `$$\n${tex}\n$$`)
  }
  if (element.matches(`${FRAME}, pre`)) {
    const code = frameCode(element, range)
    return code ? one(fence(code.code, code.language)) : []
  }
  if (element.matches('table')) return one(tableMarkdown(element, range))
  if (element.matches('hr')) return one('---')
  if (element.matches('li')) {
    const text = itemOf(element, range)
    return text ? [{ text, item: true }] : []
  }
  if (element.matches('ul, ol')) {
    const text = joinBlocks(blocksOf(element, range))
    return text ? [{ text, list: true }] : []
  }
  const heading = /^H([1-6])$/.exec(element.tagName)
  if (heading) {
    const words = inlineOf(element, range).replace(/\s+/g, ' ').trim()
    return one(words && `${'#'.repeat(Number(heading[1]))} ${words}`)
  }
  if (element.matches('blockquote, [data-alert], .ks-user-quote__text')) {
    const kind = element.getAttribute('data-alert')
    const words = joinBlocks(blocksOf(element, range))
    if (!words) return []
    return one(prefixed(kind ? `[!${kind.toUpperCase()}]\n${words}` : words, '> ', '> '))
  }
  return blocksOf(element, range)
}

/** The blocks of `parent` in `range` as Markdown, with the words between them as paragraphs. */
function blocksOf(parent: Node, range: Range | null): Block[] {
  const blocks: Block[] = []
  let line = ''
  const flush = (): void => {
    const text = line.trim()
    if (text) blocks.push({ text })
    line = ''
  }
  for (const node of parent.childNodes) {
    if (!inRange(node, range)) continue
    if (
      node instanceof Element &&
      !node.matches(`${LEFT_OUT}, ${INLINE_FORMULA}`) &&
      (node.matches(BLOCK) || node.querySelector(BLOCK))
    ) {
      flush()
      blocks.push(...blockOf(node, range))
    } else line += inlineNode(node, range, false, line === '' || line.endsWith('\n'))
  }
  flush()
  return blocks
}

/** The table that a selection from one of its cells to another lies in. */
function selectedTable(range: Range): Element | null {
  const start = elementOf(range.startContainer)
  const end = elementOf(range.endContainer)
  const table = start?.closest('table')
  if (!table || end?.closest('table') !== table) return null
  return start!.closest('td, th') === end!.closest('td, th') ? null : table
}

/** The selection within one `pre`, whose lines copy as they are, without a fence. */
const selectedPre = (range: Range): Element | null =>
  elementOf(range.commonAncestorContainer)?.closest('pre') ?? null

const containerOf = (range: Range): Element => elementOf(range.commonAncestorContainer)!

function markdownOf(range: Range): string {
  const table = selectedTable(range)
  if (table) return tableMarkdown(table, range)
  const pre = selectedPre(range)
  if (pre) return codeOf(pre, range)
  return joinBlocks(blocksOf(containerOf(range), range))
}

/** A formula as MathML alone, without the TeX that KaTeX leaves in it for copying. */
function mathElement(formula: Element): Element {
  const tex = texOf(formula)
  const display = formula.matches('[data-math-block]')
  const holder = document.createElement(display ? 'div' : 'span')
  const math = formula.querySelector('math')?.cloneNode(true)
  if (!(math instanceof Element)) {
    holder.textContent = display ? `$$${tex}$$` : `$${tex}$`
    return holder
  }
  math.querySelectorAll('annotation').forEach((annotation) => annotation.remove())
  math.querySelectorAll('semantics').forEach((part) => part.replaceWith(...part.childNodes))
  math.setAttribute('alttext', tex)
  holder.append(math)
  return holder
}

function preElement(code: string): Element {
  const pre = document.createElement('pre')
  const element = document.createElement('code')
  element.textContent = code
  pre.append(element)
  return pre
}

/** The outermost blocks and formulas of `root` that the HTML draws its own way. */
const wholeParts = (root: ParentNode): Element[] =>
  [...root.querySelectorAll(WHOLE)].filter((part) => {
    const outer = part.parentElement?.closest(WHOLE)
    return !outer || !root.contains(outer) || outer === root
  })

const KEPT_ATTRIBUTES = new Set(['href', 'src', 'alt', 'start', 'colspan', 'rowspan'])

function renamed(element: Element, tag: string): void {
  const next = document.createElement(tag)
  next.append(...element.childNodes)
  element.replaceWith(next)
}

/** What the range shows as HTML to paste elsewhere: no classes, styles or controls of Kettu's. */
function elementsOf(range: Range): Element {
  const holder = document.createElement('div')
  const table = selectedTable(range)
  if (table) {
    holder.append(tableElement(table, range))
    return holder
  }
  const pre = selectedPre(range)
  if (pre) {
    holder.append(preElement(codeOf(pre, range)))
    return holder
  }
  const container = containerOf(range)
  holder.append(range.cloneContents())
  // The copy keeps the order of the page, which still has each block's source and its lines.
  const shown = wholeParts(container).filter((part) => range.intersectsNode(part))
  wholeParts(holder).forEach((copy, at) => {
    const part = shown[at]
    if (!part) return
    if (part.matches(FORMULA)) copy.replaceWith(mathElement(part))
    else if (part.matches('table')) copy.replaceWith(tableElement(part, range))
    else {
      const code = frameCode(part, range)
      copy.replaceWith(...(code ? [preElement(code.code)] : []))
    }
  })
  for (const box of holder.querySelectorAll('[data-task-box]')) {
    box.replaceWith(box.getAttribute('aria-checked') === 'true' ? '\u2611' : '\u2610')
  }
  holder.querySelectorAll(LEFT_OUT).forEach((element) => element.remove())
  holder.querySelectorAll('[data-streamdown="strong"]').forEach((el) => renamed(el, 'strong'))
  holder.querySelectorAll('[data-alert]').forEach((el) => renamed(el, 'blockquote'))
  holder.querySelectorAll('button').forEach((el) => renamed(el, 'span'))
  for (const image of holder.querySelectorAll('img')) {
    // Kettu's own addresses for local files lead nowhere in another app.
    if (!webAddress(image.getAttribute('src'))) image.replaceWith(image.alt)
  }
  for (const element of holder.querySelectorAll('*')) {
    if (element.closest('math')) continue
    for (const name of element.getAttributeNames()) {
      if (!KEPT_ATTRIBUTES.has(name)) element.removeAttribute(name)
    }
  }
  if (container.matches('ul, ol')) {
    const list = document.createElement(container.tagName)
    const first = [...container.children].findIndex((item) => range.intersectsNode(item))
    const start = Number.parseInt(container.getAttribute('start') ?? '1', 10) || 1
    if (container.matches('ol')) list.setAttribute('start', String(start + Math.max(0, first)))
    list.append(...holder.childNodes)
    holder.append(list)
  }
  return holder
}

/** The Markdown of a passage, or '' where nothing in it can be read. */
export function passageMarkdown(range: Range): string {
  const tight = tighten(range)
  return tight ? markdownOf(wholeFormulas(tight)).trim() : ''
}

/** The parts of the selection in the messages and the other text it runs over, in order. */
function regionsOf(range: Range, root: Element): Range[] {
  const inside = containerOf(range).closest(REGION)
  if (inside && root.contains(inside)) return [range]
  return [...root.querySelectorAll(REGION)]
    .filter((region) => range.intersectsNode(region) && !region.parentElement?.closest(REGION))
    .flatMap((region) => {
      const part = document.createRange()
      part.selectNodeContents(region)
      if (region.contains(range.startContainer))
        part.setStart(range.startContainer, range.startOffset)
      if (region.contains(range.endContainer)) part.setEnd(range.endContainer, range.endOffset)
      const tight = tighten(part)
      return tight ? [tight] : []
    })
}

/** What copying `range` writes, or null to leave it to the browser: nothing of it is a reply's. */
export function copyPayload(range: Range, root: Element): CopyPayload | null {
  const tight = tighten(range)
  if (!tight || !root.contains(tight.commonAncestorContainer)) return null
  const regions = regionsOf(tight, root)
  const replies = regions.some((part) => {
    const container = containerOf(part)
    return container.closest('.markdown') || container.querySelector('.markdown')
  })
  if (!replies) return null
  const parts = regions.map(wholeFormulas)
  const text = parts
    .map(markdownOf)
    .filter((part) => part.trim())
    .join('\n\n')
  if (!text) return null
  const drawn = parts.map(elementsOf)
  const html = drawn.length === 1 ? drawn[0]!.innerHTML : drawn.map((el) => el.outerHTML).join('')
  return { text, html: `<meta charset="utf-8">${html}` }
}

/** Copies a selection in `content` as Markdown and clean HTML; in a field the browser copies. */
export function useRichCopy(content: RefObject<HTMLElement | null>): void {
  useEffect(() => {
    const root = content.current
    if (!root) return
    const copy = (event: ClipboardEvent): void => {
      const selection = window.getSelection()
      if (event.defaultPrevented || !event.clipboardData) return
      if (!selection || selection.isCollapsed || selection.rangeCount === 0) return
      if (event.target instanceof Element && event.target.closest(EDITABLE)) return
      const payload = copyPayload(selection.getRangeAt(0), root)
      if (!payload) return
      event.preventDefault()
      event.clipboardData.setData('text/plain', payload.text)
      event.clipboardData.setData('text/html', payload.html)
    }
    root.addEventListener('copy', copy)
    return () => root.removeEventListener('copy', copy)
  }, [content])
}
