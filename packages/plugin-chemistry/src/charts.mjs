import { h, s } from './dom.mjs'

const HEIGHT = 190
const PAD = { left: 50, right: 14, top: 12, bottom: 38 }

/** Round values inside a range, about `count` of them. */
function ticks(from, to, count) {
  const span = Math.abs(to - from)
  if (!(span > 0)) return [from]
  const rough = span / count
  const power = 10 ** Math.floor(Math.log10(rough))
  const step = power * ([1, 2, 5, 10].find((by) => by * power >= rough) ?? 10)
  const low = Math.min(from, to)
  const values = []
  for (let at = Math.ceil(low / step); at * step <= low + span * (1 + 1e-9); at += 1) {
    values.push(Number((at * step).toPrecision(12)))
  }
  return values
}

/** A chart that is drawn anew for the width it gets. */
function frame(label, draw) {
  const box = h('div', { class: 'chart' })
  const redraw = () => {
    const width = box.clientWidth
    if (width > 0) {
      box.replaceChildren(
        s(
          'svg',
          { width, height: HEIGHT, role: 'img', 'aria-label': label },
          ...draw(width - PAD.right, HEIGHT - PAD.bottom),
        ),
      )
    }
  }
  let drawn = 0
  new ResizeObserver(() => {
    if (box.clientWidth === drawn) return
    drawn = box.clientWidth
    redraw()
  }).observe(box)
  return { element: box, redraw }
}

/** The grid, the numbers along both axes and what they count. */
function axes({ posX, posY, right, base, xTicks, yTicks, xLabel, yLabel }) {
  const middle = (PAD.top + base) / 2
  return [
    ...yTicks.flatMap((value) => [
      s('line', { class: 'grid', x1: PAD.left, x2: right, y1: posY(value), y2: posY(value) }),
      s('text', { x: PAD.left - 5, y: posY(value) + 4, 'text-anchor': 'end' }, String(value)),
    ]),
    ...xTicks.map((value) =>
      s('text', { x: posX(value), y: base + 15, 'text-anchor': 'middle' }, String(value)),
    ),
    s('text', { x: (PAD.left + right) / 2, y: base + 32, 'text-anchor': 'middle' }, xLabel),
    s(
      'text',
      { x: 11, y: middle, 'text-anchor': 'middle', transform: `rotate(-90 11 ${middle})` },
      yLabel,
    ),
  ]
}

/** Where on the chart a click was. */
const xOf = (event) => event.clientX - event.currentTarget.getBoundingClientRect().left

function nearest(values, at, within) {
  let best = null
  let distance = within
  values.forEach((value, index) => {
    const off = Math.abs(value - at)
    if (off >= distance) return
    best = index
    distance = off
  })
  return best
}

/** Points joined by a line, with a mark on the one shown; a click picks the nearest. */
export function lineChart({ label, xLabel, yLabel, points, pick }) {
  let marked = 0
  let spots = []
  const line = s('line', { class: 'mark' })
  const dot = s('circle', { class: 'mark', r: 4.5 })
  const place = () => {
    const [x, y] = spots[marked]
    line.setAttribute('x1', x)
    line.setAttribute('x2', x)
    dot.setAttribute('cx', x)
    dot.setAttribute('cy', y)
  }
  const xs = points.map(({ x }) => x)
  const ys = points.map(({ y }) => y)
  const [x0, x1] = [Math.min(...xs), Math.max(...xs)]
  const [y0, y1] = [Math.min(...ys), Math.max(...ys)]
  const chart = frame(label, (right, base) => {
    const posX = (x) => PAD.left + ((x - x0) / (x1 - x0 || 1)) * (right - PAD.left)
    const posY = (y) => base - ((y - y0) / (y1 - y0 || 1)) * (base - PAD.top)
    const whole = xs.every(Number.isInteger)
    spots = points.map(({ x, y }) => [posX(x), posY(y)])
    line.setAttribute('y1', PAD.top)
    line.setAttribute('y2', base)
    place()
    return [
      ...axes({
        posX,
        posY,
        right,
        base,
        xTicks: ticks(x0, x1, 5).filter((value) => !whole || Number.isInteger(value)),
        yTicks: ticks(y0, y1, 4),
        xLabel,
        yLabel,
      }),
      s('polyline', { class: 'line', points: spots.map((spot) => spot.join(',')).join(' ') }),
      ...(points.length > 60
        ? []
        : spots.map(([cx, cy]) => s('circle', { class: 'dot', cx, cy, r: 2.5 }))),
      line,
      dot,
      s('rect', {
        class: 'hit',
        x: PAD.left - 8,
        y: 0,
        width: right - PAD.left + 16,
        height: base,
        onclick: (event) => {
          const at = xOf(event) + PAD.left - 8
          pick(
            nearest(
              spots.map(([one]) => one),
              at,
              Infinity,
            ),
          )
        },
      }),
    ]
  })
  return {
    element: chart.element,
    mark(index) {
      marked = index
      if (spots.length > 0) place()
    },
  }
}

/** Gaussian and Lorentzian bands of the given half width at half of their height. */
export function broaden(lines, at, halfWidth, profile) {
  let sum = 0
  for (const line of lines) {
    const squared = ((at - line.center) / halfWidth) ** 2
    sum +=
      line.intensity * (profile === 'gaussian' ? Math.exp(-Math.LN2 * squared) : 1 / (1 + squared))
  }
  return sum
}

// After RetainNote's spectrumChart, MIT, (c) 2026 Peng Yu Yan:
// https://github.com/wxyhgk/retain-note
/**
 * Lines of a spectrum and the curve they broaden into, on one scale. `data()` gives the sticks, the
 * curve and the range anew for each drawing; a click picks the nearest stick.
 */
export function spectrumChart({ label, xLabel, yLabel, data, pick }) {
  let selected = null
  const chart = frame(label, (right, base) => {
    const { from, to, sticks, intensity } = data()
    const posX = (x) => PAD.left + ((x - from) / (to - from)) * (right - PAD.left)
    // The centers of the lines are sampled too, so no narrow band falls between two samples.
    const at = Array.from({ length: 601 }, (_, index) => from + ((to - from) * index) / 600)
    at.push(...sticks.map(({ center }) => center))
    at.sort((a, b) => (to > from ? a - b : b - a))
    const curve = at.map((x) => [x, intensity(x)])
    const top = Math.max(...curve.map(([, y]) => y)) || 1
    const posY = (y) => base - (y / top) * (base - PAD.top)
    return [
      ...axes({
        posX,
        posY,
        right,
        base,
        xTicks: ticks(from, to, 5),
        yTicks: ticks(0, top, 3),
        xLabel,
        yLabel,
      }),
      s('polyline', {
        class: 'line soft',
        points: curve.map(([x, y]) => `${posX(x).toFixed(1)},${posY(y).toFixed(1)}`).join(' '),
      }),
      ...sticks.map((stick, index) => {
        const x = posX(stick.center)
        const shape = s('line', {
          class: index === selected ? 'stick on' : 'stick',
          x1: x,
          x2: x,
          y1: base,
          // One too weak to see still shows where it is.
          y2: Math.min(posY(stick.intensity), base - 3),
        })
        shape.append(s('title', null, stick.label))
        return shape
      }),
      s('rect', {
        class: pick ? 'hit' : 'none',
        x: PAD.left,
        y: 0,
        width: right - PAD.left,
        height: base,
        onclick: (event) => {
          const centers = sticks.map(({ center }) => posX(center))
          const found = nearest(centers, xOf(event) + PAD.left, 12)
          if (found !== null) pick?.(found)
        },
      }),
    ]
  })
  return {
    element: chart.element,
    redraw: chart.redraw,
    select(index) {
      selected = index
      chart.redraw()
    },
  }
}
