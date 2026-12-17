import { defaultIsovalue, parseCube } from '../vendor/fast-mol.mjs'
import { formulaOf, HARTREE_IN_KCAL } from './chem.mjs'
import { lineChart } from './charts.mjs'
import { comparePanel } from './compare-panel.mjs'
import { facts, h, icon, section } from './dom.mjs'
import { vibrationsPanel } from './vibrations-panel.mjs'
import { startPage } from './page.mjs'
import { createStage } from './stage.mjs'
import { readStructure } from './structure-files.mjs'

const POSITIVE = [37, 99, 235]
const NEGATIVE = [220, 38, 38]
const signed = (value, digits) => value.toFixed(digits).replace('-', '−')

/** The controls of a cube's isosurface. */
function surfacePanel(words, viewer, cube) {
  const top = Math.max(Math.abs(cube.min), Math.abs(cube.max))
  const bottom = top * 1e-4
  // The level runs over decades, so the slider goes by its logarithm.
  const toSlider = (level) => (Math.log(level / bottom) / Math.log(top / bottom)) * 1000
  const toLevel = (at) => bottom * (top / bottom) ** (at / 1000)
  const level = h('output')
  let next = 0
  const apply = (patch) => {
    cancelAnimationFrame(next)
    next = requestAnimationFrame(() => viewer.volume.set(patch))
  }
  const say = (value) => (level.textContent = value.toPrecision(3))
  const start = defaultIsovalue(cube)
  say(start)
  const sides = [
    ['showPositive', words.positive, POSITIVE, cube.max > 0],
    ['showNegative', words.negative, NEGATIVE, cube.min < 0],
  ].filter(([, , , has]) => has)
  return section(
    words.isosurface,
    cube.orbitals && cube.orbitals.length > 1
      ? h(
          'label',
          { class: 'field' },
          words.orbital,
          h(
            'select',
            { onchange: (event) => viewer.volume.setOrbital(Number(event.target.value)) },
            cube.orbitals.map((orbital, index) => h('option', { value: index }, String(orbital))),
          ),
        )
      : null,
    h(
      'label',
      { class: 'field' },
      words.level,
      h('input', {
        type: 'range',
        min: 0,
        max: 1000,
        value: toSlider(start),
        oninput: (event) => {
          const iso = toLevel(Number(event.target.value))
          say(iso)
          apply({ iso })
        },
      }),
      level,
    ),
    h(
      'label',
      { class: 'field' },
      words.opacity,
      h('input', {
        type: 'range',
        min: 0.1,
        max: 1,
        step: 0.02,
        value: 0.72,
        oninput: (event) => apply({ opacity: Number(event.target.value) }),
      }),
    ),
    h(
      'div',
      { class: 'field' },
      sides.map(([key, name, color]) =>
        h(
          'label',
          { class: 'check' },
          h('input', {
            type: 'checkbox',
            checked: true,
            onchange: (event) => apply({ [key]: event.target.checked }),
          }),
          h('i', { class: 'swatch', style: `background: rgb(${color.join(' ')})` }),
          name,
        ),
      ),
    ),
    facts([
      [words.grid, cube.dims.join(' × ')],
      [words.range, `${cube.min.toPrecision(3)} … ${cube.max.toPrecision(3)}`],
    ]),
  )
}

startPage((text, file, words, root, last, mount) => {
  const read = readStructure(file.name, text)
  const { records } = read
  const cube = read.cube ? parseCube(read.cube) : null
  let record = null
  let chart = null
  let compare = null

  const stage = createStage(words, {
    frameText: (index) => {
      const energy = record.energies[index]
      return Number.isFinite(energy) ? `${signed(energy, 6)} Eh` : ''
    },
    onFrame: (index) => {
      chart?.mark(index)
      compare?.show(index)
    },
  })
  const side = h('div', { class: 'side' })
  const which = h('output', { class: 'count' })
  const picker = h('input', {
    type: 'range',
    min: 0,
    max: records.length - 1,
    'aria-label': words.record,
    oninput: () => showRecord(Number(picker.value), 0),
  })
  const step = (by) => () =>
    showRecord(Math.min(Math.max(Number(picker.value) + by, 0), records.length - 1), 0)
  const recordBar = h(
    'div',
    { class: 'player' },
    h(
      'button',
      { type: 'button', 'aria-label': words.previous, onclick: step(-1) },
      icon('previous'),
    ),
    h('button', { type: 'button', 'aria-label': words.next, onclick: step(1) }, icon('next')),
    picker,
    which,
  )

  function showRecord(index, frame) {
    record = records[index]
    picker.value = String(index)
    which.textContent = `${words.record} ${words.of(index + 1, records.length)}`
    picker.setAttribute('aria-valuetext', which.textContent)
    chart = null
    compare = null
    const { symbols, frames, energies } = record
    const energyShown = read.energy ?? (frames.length === 1 ? energies[0] : null)
    const known = energies.filter(Number.isFinite)
    if (frames.length > 1 && known.length === frames.length) {
      const lowest = Math.min(...known)
      chart = lineChart({
        label: words.energyOfFrames,
        xLabel: words.frame,
        yLabel: words.relative,
        points: known.map((energy, at) => ({
          x: at + 1,
          y: (energy - lowest) * HARTREE_IN_KCAL,
        })),
        pick: stage.goTo,
      })
    }
    if (frames.length > 1) compare = comparePanel(words, record, frame)
    side.replaceChildren(
      section(
        words.structure,
        facts([
          [words.title, frames.length > 1 ? null : record.title],
          [words.formula, formulaOf(symbols.map((symbol) => ({ symbol })))],
          [words.atoms, String(symbols.length)],
          [words.frames, frames.length > 1 ? String(frames.length) : null],
          [words.records, records.length > 1 ? String(records.length) : null],
          [words.route, read.route],
          [
            words.chargeMultiplicity,
            Number.isFinite(read.charge) && Number.isFinite(read.multiplicity)
              ? `${read.charge}, ${read.multiplicity}`
              : null,
          ],
          [
            read.energy === undefined ? words.energy : words.scfEnergy,
            Number.isFinite(energyShown) ? `${signed(energyShown, 8)} Eh` : null,
          ],
        ]),
        read.cutOff ? h('p', { class: 'hint' }, words.cutOff) : null,
      ),
      ...[
        cube ? surfacePanel(words, stage.viewer, cube) : null,
        chart ? section(words.energyOfFrames, chart.element) : null,
        read.modes?.length
          ? vibrationsPanel(words, read.modes, (mode) =>
              stage.showMode(read.modes, mode, frames[0]),
            )
          : null,
        compare?.element,
      ].filter(Boolean),
    )
    stage.show(cube ? { ...record, cube: read.cube, iso: defaultIsovalue(cube) } : record, frame)
    chart?.mark(stage.frame)
  }

  root.append(
    h('div', { class: 'main' }, stage.element, records.length > 1 ? recordBar : null),
    side,
  )
  mount()
  const at = last && last.name === file.name ? last.at() : { record: 0, frame: 0 }
  const index = Math.min(at.record, records.length - 1)
  showRecord(index, Math.min(at.frame, records[index].frames.length - 1))
  if (cube) {
    stage.viewer.volume.set({ opacity: 0.72, positive: POSITIVE, negative: NEGATIVE })
  }
  return {
    name: file.name,
    at: () => ({ record: Number(picker.value), frame: stage.frame }),
    dispose: () => stage.viewer.dispose(),
  }
})
