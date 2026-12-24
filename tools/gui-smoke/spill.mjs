// @ts-check
/* global document, getComputedStyle, innerHeight, innerWidth, NodeFilter, Node */
// Finds what does not stay in its place on the page shown: a control or a word that sticks out of
// the card, row or bar it is in, a control cut off by one, controls and words that lie over each
// other, and words squeezed to a letter or two a line.
// `stretchText` makes every text longer first, as a long name or another language does, so a
// layout that only fits today's words is found too.

/**
 * @typedef {{ kind: 'out' | 'cut' | 'over' | 'squeezed', what: string, where: string, by: number }} Spill
 */

/**
 * Runs in the page.
 * @returns {Spill[]}
 */
export function findSpills() {
  /** @typedef {{ left: number, top: number, right: number, bottom: number }} Box */
  const SLACK = 2
  const CONTROL =
    'button, a[href], input, select, textarea, [role="button"], [role="switch"], [role="tab"], [role="checkbox"], [role="radio"], [role="menuitem"], [role="combobox"]'
  /** @type {Map<Element, CSSStyleDeclaration>} */
  const styles = new Map()
  /** @param {Element} el */
  const styleOf = (el) => {
    let style = styles.get(el)
    if (!style) styles.set(el, (style = getComputedStyle(el)))
    return style
  }
  /** @param {Element} el */
  const floats = (el) => ['absolute', 'fixed'].includes(styleOf(el).position)
  /** @param {string} value */
  const seen = (value) => value !== 'transparent' && !/, 0\)$|\/ 0\)$/.test(value)
  /** @param {Element} el Whether it draws an edge a person sees as the end of a part. */
  const isFrame = (el) => {
    if (el.matches('html, body, svg, svg *, input, textarea')) return false
    const style = styleOf(el)
    if (style.display === 'inline' || style.display === 'contents') return false
    if (el.matches('.cells')) return true
    const line = ['Top', 'Right', 'Bottom', 'Left'].every(
      (side) =>
        parseFloat(/** @type {any} */ (style)[`border${side}Width`]) > 0 &&
        seen(/** @type {any} */ (style)[`border${side}Color`]),
    )
    const round = parseFloat(style.borderTopLeftRadius) > 0
    return line || (round && (seen(style.backgroundColor) || style.boxShadow !== 'none'))
  }
  /** @param {string} value */
  const clips = (value) => value !== 'visible'
  /** @param {string} value */
  const scrolls = (value) => value === 'auto' || value === 'scroll'
  /** @param {Box} a @param {Box} b @returns {Box} */
  const meet = (a, b) => ({
    left: Math.max(a.left, b.left),
    top: Math.max(a.top, b.top),
    right: Math.min(a.right, b.right),
    bottom: Math.min(a.bottom, b.bottom),
  })
  /** @param {Box} box */
  const empty = (box) => box.right - box.left < 1 || box.bottom - box.top < 1

  /** @param {Element | null} el */
  const nameOf = (el) => {
    if (!el) return ''
    const marks = [...el.attributes]
      .filter((it) => /^data-(kettu|slot|cell|setting|item|market|page|ab|update)/.test(it.name))
      .slice(0, 2)
      .map((it) => `[${it.name}${it.value ? `="${it.value.slice(0, 30)}"` : ''}]`)
      .join('')
    const classes = (el.getAttribute('class') ?? '').split(/\s+/).filter(Boolean)
    // Our own class names lead to the file; utilities are only told when there is nothing else.
    const own = classes.filter((it) => /^(k|ui|mk|mx|kettu|kmp|pf|topo)[\w]*-/.test(it)).slice(0, 2)
    const shown = own.length > 0 || marks ? own : classes.slice(0, 4)
    return el.tagName.toLowerCase() + shown.map((it) => `.${it}`).join('') + marks
  }
  /** @param {Element} el */
  const pathOf = (el) => {
    const path = [nameOf(el)]
    for (let at = el.parentElement; at && path.length < 4; at = at.parentElement) {
      const name = nameOf(at)
      if (/[.[]/.test(name) && !path.includes(name)) path.unshift(name)
    }
    return path.join(' > ')
  }
  /** @param {Element} el */
  const wordsOf = (el) =>
    (el.getAttribute('aria-label') || el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 40)

  /** @type {{ el: Element, box: Box, control: boolean, text?: boolean }[]} */
  const things = []
  // With a dialog or a menu open, what lies under it is not looked at.
  const modal = [...document.querySelectorAll('[role="dialog"][data-open], [data-settings-dialog]')]
    .filter((el) => el.checkVisibility())
    .pop()
  const root = modal ?? document.body
  for (const el of root.querySelectorAll(`${CONTROL}, svg, img`)) {
    if (el.parentElement?.closest('svg')) continue
    const control = el.matches(CONTROL)
    if (!control && el.closest(CONTROL)) continue
    things.push({ el, box: el.getBoundingClientRect(), control })
  }
  const texts = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
  const range = document.createRange()
  for (let node = texts.nextNode(); node; node = texts.nextNode()) {
    const el = node.parentElement
    if (!el || !node.nodeValue?.trim() || el.closest('svg, script, style')) continue
    range.selectNodeContents(node)
    things.push({ el, box: range.getBoundingClientRect(), control: false, text: true })
  }

  /** @type {Map<string, Spill>} */
  const found = new Map()
  /** @param {Spill} spill */
  const report = (spill) => {
    const key = `${spill.kind} ${spill.where}`
    const had = found.get(key)
    if (!had || had.by < spill.by) found.set(key, { ...spill, by: Math.round(spill.by) })
  }
  /** @type {{ el: Element, box: Box, text: boolean, over: Element | null }[]} */
  const placed = []

  for (const { el, box, control, text = false } of things) {
    if (empty(box)) continue
    if (!el.checkVisibility({ opacityProperty: true, visibilityProperty: true })) continue
    if (el.closest('[aria-hidden="true"], [inert], .sr-only, .xterm, .cm-editor')) continue
    // The lanes' window on time cuts what began before it, and a chart is panned.
    if (el.closest('.ui-alc__clip, .react-flow__viewport, .topo-world')) continue
    // What is laid over the page on purpose is out of the flow, and so is what is in it.
    let floating = floats(el)
    /** @type {Box} */
    let visible = { left: box.left, top: box.top, right: box.right, bottom: box.bottom }
    let scrolled = false
    let cutBy = null
    let lost = 0
    let framed = false
    for (let at = el === root ? null : control ? el.parentElement : el; at;) {
      const style = styleOf(at)
      const edge = at.getBoundingClientRect()
      const x = clips(style.overflowX)
      const y = clips(style.overflowY)
      if (!floating && !framed && at !== el && isFrame(at)) {
        framed = true
        const by = Math.max(
          visible.right - edge.right,
          edge.left - visible.left,
          visible.bottom - edge.bottom,
          edge.top - visible.top,
        )
        if (by > SLACK && !scrolls(style.overflowX) && !scrolls(style.overflowY) && !x && !y) {
          report({ kind: 'out', what: wordsOf(el), where: `${pathOf(el)} <<< ${nameOf(at)}`, by })
        }
      }
      if (x || y) {
        const margin = parseFloat(style.overflowClipMargin) || 0
        const kept = meet(visible, {
          left: x ? edge.left - margin : -Infinity,
          right: x ? edge.right + margin : Infinity,
          top: y ? edge.top - margin : -Infinity,
          bottom: y ? edge.bottom + margin : Infinity,
        })
        // A list scrolls what it cuts into sight; text in one is cut with an ellipsis.
        if (scrolls(style.overflowX) || scrolls(style.overflowY)) scrolled = true
        else if (!cutBy && !scrolled) {
          cutBy = at
          // One folded to nothing hides what it holds on purpose.
          if (!empty(edge)) {
            lost = Math.max(
              visible.right - visible.left - Math.max(0, kept.right - kept.left),
              visible.bottom - visible.top - Math.max(0, kept.bottom - kept.top),
            )
          }
        }
        visible = kept
      }
      if (empty(visible)) break
      if (at === root) break
      if (floats(at)) floating = true
      at = at.parentElement
    }
    if (control && cutBy && lost > 4) {
      report({
        kind: 'cut',
        what: wordsOf(el),
        where: `${pathOf(el)} <<< ${nameOf(cutBy)}`,
        by: lost,
      })
    }
    if (empty(visible)) continue
    if (text) {
      const size = parseFloat(styleOf(el).fontSize)
      const wide = box.right - box.left
      const narrow = wide < size * 2.5 && box.bottom - box.top > size * 4
      if (narrow && styleOf(el).writingMode === 'horizontal-tb') {
        const by = box.bottom - box.top
        report({ kind: 'squeezed', what: wordsOf(el), where: pathOf(el), by })
      }
    }
    if ((control || text) && !el.matches('input[type="hidden"]')) {
      // What floats in a card, such as its close button, still has to keep clear of its words.
      let over = null
      for (let at = floating ? el : null; at && !over && at !== root; at = at.parentElement) {
        if (at !== el && floats(at) && isFrame(at)) break
        if (at !== el && !floats(at) && isFrame(at)) over = at
      }
      // One that draws nothing is a card's whole surface made clickable.
      const drawn = !floating || el.textContent?.trim() || el.querySelector('svg, img')
      if (!floating || (over && control && drawn)) placed.push({ el, box: visible, text, over })
    }
  }

  placed.sort((a, b) => a.box.top - b.box.top)
  for (let i = 0; i < placed.length; i++) {
    for (let j = i + 1; j < placed.length; j++) {
      const a = placed[i]
      const b = placed[j]
      if (b.box.top >= a.box.bottom) break
      if (a.el.contains(b.el) || b.el.contains(a.el)) continue
      if (a.over && b.over) continue
      // A field's own button, such as the arrow that opens its list, lies in the field.
      if ((a.over || b.over) && (a.el.matches('input') || b.el.matches('input'))) continue
      if ((a.over && !a.over.contains(b.el)) || (b.over && !b.over.contains(a.el))) continue
      const both = meet(a.box, b.box)
      const by = Math.min(both.right - both.left, both.bottom - both.top)
      // Lines of text stand close, so the boxes of two may touch by a few pixels.
      if (
        by <= (a.text || b.text ? 6 : 3) ||
        a.el.compareDocumentPosition(b.el) & Node.DOCUMENT_POSITION_CONTAINS
      )
        continue
      const x = Math.min(innerWidth - 1, Math.max(0, (both.left + both.right) / 2))
      const y = Math.min(innerHeight - 1, Math.max(0, (both.top + both.bottom) / 2))
      const top = document.elementFromPoint(x, y)
      // Something else covers both there, such as a dialog.
      if (!top || (!a.el.contains(top) && !b.el.contains(top))) continue
      report({
        kind: 'over',
        what: `${wordsOf(a.el)} / ${wordsOf(b.el)}`,
        where: `${pathOf(a.el)} <<< ${nameOf(b.el)}`,
        by,
      })
    }
  }
  return [...found.values()].sort((a, b) => b.by - a.by)
}

/**
 * Makes the words of the page longer until `restoreText`: a control's by half, as another language
 * does, and others' as a long name or path does. Runs in the page.
 */
export function stretchText() {
  const texts = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT)
  /** @type {[Node, string][]} */
  const had = []
  for (let node = texts.nextNode(); node; node = texts.nextNode()) {
    const el = node.parentElement
    const text = node.nodeValue ?? ''
    if (!el || text.trim().length < 2 || /^[\s\d.,:%/+\u00d7-]+$/.test(text)) continue
    if (el.closest('svg, script, style, kbd, .xterm, .cm-editor, [contenteditable="true"]'))
      continue
    had.push([node, text])
  }
  for (const [node, text] of had) {
    const control = node.parentElement?.closest('button, [role="tab"], [role="button"], label, th')
    const words = text.trim()
    // A sentence only gets longer; a name may also have no place to break.
    const name = words.length <= 32 && !/[.\u3002]$/.test(words)
    node.nodeValue = control
      ? words + words.slice(0, Math.max(2, Math.ceil(words.length / 2)))
      : name
        ? `${words} ${words}-${words.replaceAll(' ', '_')} ${words}`
        : `${words} ${words}`
  }
  Object.assign(globalThis, { __stretched: had })
}

/** Puts the page's own words back, but where the app wrote new ones meanwhile. */
export function restoreText() {
  const page = /** @type {{ __stretched?: [Node, string][] }} */ (globalThis)
  for (const [node, text] of page.__stretched ?? []) if (node.isConnected) node.nodeValue = text
  page.__stretched = []
}
