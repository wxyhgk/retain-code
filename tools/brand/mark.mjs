// RetainCode's icon, a C around a prompt on a black tile, and the glyphs the trays use, from the
// outlines in src/common/shared/brand.ts, and the same mark in the colors of the other app icons.

import { MARK, MARK_COLORS } from '../../src/common/shared/brand.ts'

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

/** The app icons to choose from, by their ids in settings: the mark in other colors. */
export const APP_ICON_COLORS = {
  kettu: MARK_COLORS,
  ink: { tile: '#1c1b18', ring: '#ffffff', prompt: '#ffffff' },
  paper: { tile: '#f4f3ee', ring: '#1c1b18', prompt: '#fa5615' },
  'orange-flat': { tile: '#fa5615', ring: '#ffffff', prompt: '#ffffff' },
  'ink-sheets': { tile: '#1c1b18', ring: '#ff6a2b', prompt: '#ff6a2b' },
  'paper-sheets': { tile: '#f4f3ee', ring: '#1c1b18', prompt: '#1c1b18' },
  'origami-kettu': { tile: '#a63a12', ring: '#ffe9d6', prompt: '#ffb27a' },
  'origami-warm': { tile: '#f6e0c4', ring: '#8a4a1f', prompt: '#fa5615' },
  'origami-orange': { tile: '#ffb14a', ring: '#5a2408', prompt: '#ffffff' },
  'origami-ink': { tile: '#2e2e33', ring: '#a3a3ad', prompt: '#ffffff' },
  'origami-paper': { tile: '#ffffff', ring: '#7484a6', prompt: '#fa5615' },
  'origami-night': { tile: '#14213d', ring: '#dce6fa', prompt: '#7fa8ff' },
  'origami-sage': { tile: '#2f5d50', ring: '#e6f2ea', prompt: '#ffc766' },
  'origami-indigo': { tile: '#3b3fa8', ring: '#ffffff', prompt: '#aab2ff' },
  'origami-rose': { tile: '#c2386b', ring: '#ffffff', prompt: '#ffc2d6' },
}

const round = (v) => +v.toFixed(5)

/** The icon as SVG text on a 1024 px canvas, in the default colors or another app icon's. */
export function markSvg(framing = 'tile', colors = MARK_COLORS) {
  if (!MARK_FRAMINGS.includes(framing)) throw new Error(`Unknown framing: ${framing}`)
  const side = framing === 'tile' ? TILE : CANVAS
  const edge = (CANVAS - side) / 2
  const radius =
    framing === 'tile' || framing === 'mark' ? round((TILE_RADIUS * side) / TILE) : undefined
  const c = CANVAS / 2
  const ground =
    framing === 'glyph'
      ? ''
      : `<rect x="${edge}" y="${edge}" width="${side}" height="${side}"${radius ? ` rx="${radius}"` : ''} fill="${colors.tile}"/>`
  const glyph =
    framing === 'background'
      ? ''
      : `<g transform="translate(${c} ${c}) scale(${round(side / DRAWN_TILE)}) translate(${-c} ${-c})">` +
        `<path d="${MARK.ring}" fill="${colors.ring}"/>` +
        `<path d="${MARK.prompt}" fill="${colors.prompt}"/></g>`
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${CANVAS}" height="${CANVAS}" viewBox="0 0 ${CANVAS} ${CANVAS}">${ground}${glyph}</svg>\n`
}

// The mark's height on the tray's 18 pt canvas, and the canvas Linux pads it to.
/** The menu bar's canvas in points. */
export const GLYPH_CANVAS = 18
/**
 * `menubar`, the 18 pt canvas of a macOS template image; `tray`, the mark filling a square;
 * `linux-tray`, a padded 20 pt canvas for Linux tray PNGs.
 */
const GLYPH_FRAMINGS = ['menubar', 'tray', 'linux-tray']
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
