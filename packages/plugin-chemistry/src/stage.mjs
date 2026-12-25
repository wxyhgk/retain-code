// The picture of a structure with its controls: the toolbar over it, the player under it.
import { createViewer } from '../vendor/fast-mol.mjs'
import { h, icon, segmented } from './dom.mjs'
import { moveWithTwoFingers } from './two-fingers.mjs'

const MAX_ATOMS = 4000
const still = matchMedia('(prefers-reduced-motion: reduce)')

const varOf = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim()

/** Frames per second of a path: slow enough to follow a short one, faster for a long trajectory. */
const paceOf = (frames) => Math.min(20, Math.max(5.5, frames / 12))

/** A measurement of atoms, counted from 1 as the labels count them. */
function readingOf({ kind, atoms, text }, symbols, words) {
  const name = { distance: words.distance, angle: words.angle }[kind] ?? words.torsion
  return `${name} ${atoms.map((at) => `${symbols[at]}${at + 1}`).join('-')}: ${text}`
}

/**
 * Makes the stage. `frameText(index)` is what the player says of a frame besides its number, and
 * `onFrame(index)` hears of each frame of the structure that is shown, not of a mode's swing;
 * `onModeEnd()` hears that the user went from a mode back to the frames.
 */
export function createStage(
  words,
  { frameText = () => '', onFrame = () => {}, onModeEnd = () => {} } = {},
) {
  const reading = h('div', { class: 'reading', role: 'status' })
  const overlay = h('div', { class: 'overlay', hidden: true })
  const canvas = h('canvas', { tabindex: 0, role: 'img', 'aria-label': words.canvas })
  const viewer = createViewer(canvas, {
    autoRotate: false,
    bondsPerFrame: true,
    maxAtoms: MAX_ATOMS,
  })

  const picture = h('div', { class: 'picture' }, canvas, reading, overlay)
  moveWithTwoFingers(picture, canvas, () => viewer)

  /** The structure as it is without a mode, and the mode shown over it. */
  let structure = null
  let mode = null

  const labels = h(
    'select',
    { 'aria-label': words.labels, onchange: () => (viewer.display.labels = labels.value) },
    [
      ['none', words.labelNone],
      ['element', words.labelElement],
      ['index', words.labelNumber],
      ['both', words.labelBoth],
    ].map(([value, text]) => h('option', { value }, text)),
  )
  const hydrogens = h(
    'button',
    {
      type: 'button',
      'aria-pressed': 'true',
      onclick: () => {
        viewer.display.hydrogens = !viewer.display.hydrogens
        hydrogens.setAttribute('aria-pressed', String(viewer.display.hydrogens))
      },
    },
    words.hydrogens,
  )
  const measure = h(
    'button',
    {
      type: 'button',
      'aria-pressed': 'false',
      onclick: () => {
        viewer.measure.mode = !viewer.measure.mode
        measure.setAttribute('aria-pressed', String(viewer.measure.mode))
        reading.textContent = viewer.measure.mode ? words.measureHint : ''
      },
    },
    icon('ruler'),
    words.measure,
  )
  viewer.measure.onChange = (found) => {
    if (found) reading.textContent = readingOf(found, structure.symbols, words)
    else reading.textContent = viewer.measure.mode ? words.measureHint : ''
  }

  const play = h('button', { type: 'button', class: 'round', onclick: () => toggle() })
  const seek = h('input', {
    type: 'range',
    min: 0,
    'aria-label': words.frame,
    oninput: () => goTo(Number(seek.value)),
  })
  const count = h('output', { class: 'count' })
  const player = h('div', { class: 'player', hidden: true }, play, seek, count)

  function showPlaying() {
    const label = viewer.playback.playing ? words.pause : words.play
    play.replaceChildren(icon(viewer.playback.playing ? 'pause' : 'play'))
    play.setAttribute('aria-label', label)
    play.title = label
  }

  function showFrame() {
    const at = viewer.playback.frame
    seek.value = String(at)
    const text = frameText(at)
    count.textContent = `${text ? `${text} · ` : ''}${words.of(at + 1, structure.frames.length)}`
    seek.setAttribute('aria-valuetext', count.textContent)
  }

  function toggle() {
    viewer.playback.playing = !viewer.playback.playing
    showPlaying()
  }

  function goTo(index) {
    if (!structure) return
    if (mode) {
      leaveMode()
      onModeEnd()
    }
    viewer.playback.playing = false
    showPlaying()
    viewer.playback.frame = index
  }

  viewer.playback.onChange = (index) => {
    if (mode) return
    showFrame()
    onFrame(index)
  }

  /** Loads what is drawn and keeps how the user turned it, when the atoms are the same. */
  function draw(input, sameAtoms) {
    const view = sameAtoms ? viewer.view : null
    viewer.load(input)
    if (view) viewer.view = view
  }

  function drawStructure(index, sameAtoms) {
    if (structure.cube) viewer.volume.load(structure.cube, { iso: structure.iso })
    else draw(structure, sameAtoms)
    const frames = structure.frames.length
    viewer.playback.fps = paceOf(frames)
    viewer.playback.playing = false
    viewer.playback.frame = Math.min(Math.max(index, 0), frames - 1)
    player.hidden = frames < 2
    seek.max = String(frames - 1)
    showPlaying()
    showFrame()
  }

  function leaveMode() {
    const { back } = mode
    mode = null
    drawStructure(back, true)
  }

  const paint = () => {
    viewer.set({ background: varOf('--bg-surface') || 'Canvas' })
    viewer.modes.arrowColor = varOf('--attention') || 'orange'
  }
  paint()
  window.kettuEditor.onTheme(paint)

  return {
    viewer,
    element: h(
      'div',
      { class: 'stage' },
      h(
        'div',
        { class: 'toolbar', role: 'toolbar', 'aria-label': words.structure },
        segmented(
          words.style,
          [
            ['ball-stick', words.ballStick],
            ['stick', words.stick],
            ['spacefill', words.spacefill],
          ],
          'ball-stick',
          (value) => (viewer.display.representation = value),
        ),
        labels,
        hydrogens,
        measure,
        h(
          'button',
          {
            type: 'button',
            'aria-label': words.resetView,
            title: words.resetView,
            onclick: () => viewer.resetView(),
          },
          icon('reset'),
        ),
      ),
      picture,
      player,
    ),
    goTo,
    get frame() {
      return mode ? mode.back : viewer.playback.frame
    },
    /** Shows a structure at a frame; `cube` draws its field over the atoms it holds. */
    show(next, index = 0) {
      const count = next.symbols.length
      const fits = count <= MAX_ATOMS
      overlay.hidden = fits
      overlay.textContent = fits ? '' : words.tooManyAtoms(count, MAX_ATOMS)
      if (!fits) return
      const sameAtoms = structure !== null && next.symbols.join() === structure.symbols.join()
      structure = next
      mode = null
      drawStructure(index, sameAtoms && !next.cube)
    },
    /** Says why there is no picture. */
    none(reason) {
      overlay.hidden = false
      overlay.textContent = reason
    },
    /** Moves the atoms along a mode about `frame`, the geometry it belongs to; null stops it. */
    showMode(modes, index, frame) {
      if (index === null) {
        if (mode) leaveMode()
        return
      }
      const back = mode ? mode.back : viewer.playback.frame
      mode = { back }
      draw({ symbols: structure.symbols, frames: [frame], modes }, true)
      const { view } = viewer
      viewer.modes.show(index, { arrows: true })
      viewer.view = view
      viewer.playback.fps = 20
      viewer.playback.playing = !still.matches
      showPlaying()
    },
  }
}
