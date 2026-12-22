// RetainCode's icon, a C around a prompt on a black tile, and the glyphs the trays use, from the
// outlines in src/common/shared/brand.ts. tools/brand/fox.mjs holds Kettu's fox, which stays on
// offer as other app icons.

import { MARK, MARK_COLORS } from '../../src/common/shared/brand.ts'
import { GLYPH_CANVAS, GLYPH_FRAMINGS } from './fox.mjs'

const CANVAS = MARK.canvas
// The tile is drawn 824 px wide on the canvas; the framings scale it from its centre.
const DRAWN_TILE = 824
const TILE = 960
const TILE_RADIUS = 215

/**
 * The framings: `tile`, the icon as shipped, a rounded tile centred on the canvas with transparent
 * corners; `mark`, that tile filling the canvas; `square`, with square corners, for places that
 * round them themselves; `background` and `glyph`, the square's two layers apart.
 */
export const MARK_FRAMINGS = ['tile', 'mark', 'square', 'background', 'glyph']

const round = (v) => +v.toFixed(5)

/** The icon as SVG text on a 1024 px canvas. */
export function markSvg(framing = 'tile') {
  if (!MARK_FRAMINGS.includes(framing)) throw new Error(`Unknown framing: ${framing}`)
  const side = framing === 'tile' ? TILE : CANVAS
  const edge = (CANVAS - side) / 2
  const radius =
    framing === 'tile' || framing === 'mark' ? round((TILE_RADIUS * side) / TILE) : undefined
  const c = CANVAS / 2
  const ground =
    framing === 'glyph'
      ? ''
      : `<rect x="${edge}" y="${edge}" width="${side}" height="${side}"${radius ? ` rx="${radius}"` : ''} fill="${MARK_COLORS.tile}"/>`
  const glyph =
    framing === 'background'
      ? ''
      : `<g transform="translate(${c} ${c}) scale(${round(side / DRAWN_TILE)}) translate(${-c} ${-c})">` +
        `<path d="${MARK.ring}" fill="${MARK_COLORS.ring}"/>` +
        `<path d="${MARK.prompt}" fill="${MARK_COLORS.prompt}"/></g>`
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${CANVAS}" height="${CANVAS}" viewBox="0 0 ${CANVAS} ${CANVAS}">${ground}${glyph}</svg>\n`
}

// The mark's height on the tray's 18 pt canvas, and the canvas Linux pads it to.
const GLYPH_HEIGHT = 16
const LINUX_TRAY_CANVAS = 20

/**
 * The tray's glyph as SVG text, `size` px wide (the framing's side by default) in `color`, its top
 * and left edges on whole pixels at that size.
 */
export function markGlyphSvg(framing = 'menubar', { size, color = '#000' } = {}) {
  if (!GLYPH_FRAMINGS.includes(framing)) throw new Error(`Unknown framing: ${framing}`)
  const side =
    framing === 'tray' ? GLYPH_HEIGHT : framing === 'linux-tray' ? LINUX_TRAY_CANVAS : GLYPH_CANVAS
  const px = size ?? side
  const { x, y, width, height } = MARK.box
  const scale = GLYPH_HEIGHT / height
  const unit = px / side
  const snap = (extent) => Math.round(((side - extent * scale) / 2) * unit) / unit
  const transform = `translate(${round(snap(width))} ${round(snap(height))}) scale(${round(scale)}) translate(${-x} ${-y})`
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" width="${px}" height="${px}" viewBox="0 0 ${side} ${side}">` +
    `<g transform="${transform}" fill="${color}"><path d="${MARK.ring}"/><path d="${MARK.prompt}"/></g></svg>\n`
  )
}
