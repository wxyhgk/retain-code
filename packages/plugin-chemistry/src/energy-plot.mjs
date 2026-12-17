// The drawing of a reaction's energies as papers have it: a level for each species and dashed lines
// from one to the next.
// Adapted from RetainNote's energyFigure, MIT, (c) 2026 Peng Yu Yan:
// https://github.com/wxyhgk/retain-note
import { s } from './dom.mjs'

const SIZE = 12
const BAR = 64
const PLOT = 220
const LEFT = 44
/** The colors of the paths, in page.css; a later path starts over. */
const STYLES = 4

const round = (number) => Math.round(number * 10) / 10

/** About how wide a text is drawn; a Chinese character is as wide as two Latin ones. */
function textWidth(text) {
  let width = 0
  for (const char of text) width += char >= '⺀' ? SIZE : SIZE * 0.6
  return width
}

/**
 * The column of each level: the first path's one after another. In a later path a species that an
 * earlier one has keeps its column, and those between are spread evenly.
 */
function columnsOf(paths) {
  const columns = new Map()
  const placed = paths.map(({ levels }) => {
    const known = levels.map(({ name }) => columns.get(name))
    const anchors = known.flatMap((column, index) => (column === undefined ? [] : [index]))
    const at = known.map((column, index) => {
      if (column !== undefined) return column
      const before = anchors.findLast((anchor) => anchor < index)
      const after = anchors.find((anchor) => anchor > index)
      if (before === undefined && after === undefined) return index
      if (before === undefined) return known[after] - (after - index)
      if (after === undefined) return known[before] + (index - before)
      const share = (index - before) / (after - before)
      return known[before] + (known[after] - known[before]) * share
    })
    levels.forEach(({ name }, index) => {
      if (!columns.has(name)) columns.set(name, at[index])
    })
    return at
  })
  const least = Math.min(0, ...placed.flat())
  return placed.map((at) => at.map((column) => column - least))
}

/**
 * Where the labels of each column go, from the top down: the energy over its level and the name
 * under it. A name the next level down has too is said once, there, and an energy without room
 * over its level goes under it.
 */
function labelsOf(levels) {
  const columns = Map.groupBy(levels, ({ column }) => column)
  return [...columns.values()].flatMap((column) => {
    column.sort((a, b) => a.y - b.y)
    const laid = []
    for (const [index, level] of column.entries()) {
      const above = laid[index - 1]
      const taken = above ? (above.named ? SIZE + 8 : 0) + (above.below ? SIZE + 4 : 0) : 0
      const room = above ? level.y - above.y - taken : Infinity
      laid.push({
        ...level,
        named: column[index + 1]?.name !== level.name,
        below: room < SIZE + 6,
      })
    }
    return laid
  })
}

/**
 * The diagram of `paths`, each a name and levels of a name, a value and how it is written; null
 * without a level.
 */
export function energyPlot({ title, axis, paths: all }, words) {
  const paths = all
    .map((path, index) => ({
      ...path,
      name: path.name || words.pathNumber(index + 1),
      style: `path-${index % STYLES}`,
    }))
    .filter(({ levels }) => levels.length > 0)
  const levels = paths.flatMap((path) => path.levels)
  if (levels.length === 0) return null
  const columns = columnsOf(paths)
  const step = Math.max(110, ...levels.map(({ name }) => textWidth(name) + 24))
  const legend = paths.length > 1
  const top = 30 + (legend ? 24 : 0)
  const values = levels.map(({ value }) => value)
  const high = Math.max(...values)
  const low = Math.min(...values)
  const posY = (value) =>
    round(top + (high === low ? PLOT / 2 : ((high - value) / (high - low)) * PLOT))
  const posX = (column) => round(LEFT + 12 + column * step + (step - BAR) / 2)

  const bottom = top + PLOT + 12
  const middle = round((top - 20 + bottom) / 2)
  const shapes = [
    s('line', { class: 'axis', x1: LEFT, y1: bottom, x2: LEFT, y2: top - 20 }),
    s('path', {
      class: 'arrow',
      d: `M${LEFT - 4} ${top - 12}L${LEFT} ${top - 22}L${LEFT + 4} ${top - 12}Z`,
    }),
    s(
      'text',
      { class: 'name', x: -middle, y: 16, transform: 'rotate(-90)' },
      axis || words.relativeEnergy,
    ),
  ]

  // The lines between lie under the levels, and the labels over them all.
  const drawn = new Map()
  const bars = []
  paths.forEach((path, which) => {
    const { style } = path
    path.levels.forEach((level, index) => {
      const column = columns[which][index]
      const x = posX(column)
      const y = posY(level.value)
      const before = path.levels[index - 1]
      if (before) {
        shapes.push(
          s('line', {
            class: `link ${style}`,
            x1: posX(columns[which][index - 1]) + BAR,
            y1: posY(before.value),
            x2: x,
            y2: y,
          }),
        )
      }
      // A species two paths share at one energy is drawn once.
      const key = `${column}|${level.name}|${level.value}`
      if (drawn.has(key)) return
      drawn.set(key, { column, x, y, name: level.name, shown: level.shown })
      bars.push(s('line', { class: `level ${style}`, x1: x, y1: y, x2: x + BAR, y2: y }))
    })
  })
  shapes.push(...bars)
  let lowest = top + PLOT
  for (const { x, y, name, shown, named, below } of labelsOf([...drawn.values()])) {
    const center = x + BAR / 2
    const valueY = below ? y + SIZE + 6 : y - 6
    shapes.push(s('text', { class: 'value', x: center, y: round(valueY) }, shown))
    if (!named) continue
    const nameY = round(y + SIZE + 6 + (below ? SIZE + 4 : 0))
    shapes.push(s('text', { class: 'name', x: center, y: nameY }, name))
    lowest = Math.max(lowest, nameY)
  }
  let along = LEFT + 16
  if (legend) {
    for (const { name, style } of paths) {
      shapes.push(
        s('line', { class: `link ${style}`, x1: along, y1: 14, x2: along + 24, y2: 14 }),
        s('text', { class: 'legend', x: along + 30, y: 18 }, name),
      )
      along += 30 + textWidth(name) + 20
    }
  }

  const width = Math.ceil(
    Math.max(along, LEFT + 12 + (Math.max(...columns.flat()) + 1) * step + 12),
  )
  const height = Math.ceil(Math.max(top + PLOT + 34, lowest + 8))
  return s(
    'svg',
    {
      viewBox: `0 0 ${width} ${height}`,
      role: 'img',
      'aria-label': title || words.energyDiagram,
      // It shrinks to the pane until the letters would be too small, and then scrolls.
      style: `min-width: ${round(width * 0.75)}px; max-width: ${round(width * 1.5)}px`,
    },
    ...shapes,
  )
}
