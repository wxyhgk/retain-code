const SVG = 'http://www.w3.org/2000/svg'

/** Sets what `h` and `s` take: `on*` listeners, properties the element has, and attributes. */
function assign(node, props) {
  for (const [name, value] of Object.entries(props ?? {})) {
    if (value === undefined || value === null || value === false) continue
    if (name.startsWith('on')) node.addEventListener(name.slice(2), value)
    else if (name === 'value') node.value = value
    else node.setAttribute(name, value === true ? '' : String(value))
  }
}

/** An HTML element with its attributes, listeners and children. */
export function h(tag, props, ...children) {
  const node = document.createElement(tag)
  node.append(...children.flat().filter((child) => child !== null && child !== undefined))
  assign(node, props)
  return node
}

/** An SVG element. */
export function s(tag, props, ...children) {
  const node = document.createElementNS(SVG, tag)
  node.append(...children)
  assign(node, props)
  return node
}

/** Outlines on a 16 by 16 grid, in the text's color. */
const ICONS = {
  play: 'M5 3.2v9.6L12.5 8z',
  pause: 'M5 3v10M11 3v10',
  previous: 'M10 3.5L5.5 8l4.5 4.5',
  next: 'M6 3.5L10.5 8 6 12.5',
  reset: 'M13 8a5 5 0 1 1-1.6-3.7M13 2.5V5h-2.6',
  ruler: 'M2.5 10.5l8-8 3 3-8 8zM5 8l1.5 1.5M7.5 5.5L9 7',
}

export function icon(name) {
  return s(
    'svg',
    { viewBox: '0 0 16 16', class: 'icon', 'aria-hidden': 'true' },
    s('path', { d: ICONS[name] }),
  )
}

/** A group of buttons one of which is on. `pick` hears of a change; the result sets it. */
export function segmented(label, options, value, pick) {
  const buttons = options.map(([id, text]) =>
    h('button', { type: 'button', onclick: () => choose(id) }, text),
  )
  const show = (id) =>
    options.forEach(([one], index) =>
      buttons[index].setAttribute('aria-pressed', String(one === id)),
    )
  const choose = (id) => {
    show(id)
    pick(id)
  }
  show(value)
  return h('div', { class: 'segmented', role: 'group', 'aria-label': label }, buttons)
}

/** A number field that gives `changed` only values inside its bounds. */
export function numberField(label, { value, min, max, step }, changed) {
  const input = h('input', { type: 'number', min, max, step, value, required: true })
  input.addEventListener('input', () => {
    if (input.checkValidity()) changed(Number(input.value))
  })
  return h('label', { class: 'field' }, label, input)
}

/** A titled part of the side panel. */
export function section(title, ...children) {
  return h('section', null, h('h2', null, title), ...children)
}

/** Rows of a name and a value; one without a value is left out. */
export function facts(rows) {
  return h(
    'dl',
    null,
    rows
      .filter(([, value]) => value !== null && value !== undefined && value !== '')
      .flatMap(([name, value, tone]) => [
        h('dt', null, name),
        h('dd', { class: tone ?? null }, value),
      ]),
  )
}
