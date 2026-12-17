import { formulaOf, HARTREE_IN_EV, HARTREE_IN_KCAL } from './chem.mjs'
import { broaden, lineChart, spectrumChart } from './charts.mjs'
import { comparePanel } from './compare-panel.mjs'
import { facts, h, section } from './dom.mjs'
import { startPage } from './page.mjs'
import { convergenceOf } from './qc/convergence.mjs'
import { parseQcOutput } from './qc/qc.mjs'
import { createStage } from './stage.mjs'
import { coordinatesOf, UnreadableError } from './structure-files.mjs'
import { vibrationsPanel } from './vibrations-panel.mjs'

/** Planck's constant times the speed of light, in eV nm. */
const EV_NM = 1239.841984
/** Half width of a UV-Vis band, in eV. */
const UV_HALF_WIDTH = 0.15

const signed = (value, digits) => value.toFixed(digits).replace('-', '−')
const hartree = (value) => (value === null ? null : `${signed(value, 6)} Eh`)
const orbital = (value) =>
  value === null ? null : `${signed(value, 5)} Eh (${signed(value * HARTREE_IN_EV, 2)} eV)`

function duration(words, seconds) {
  if (seconds === null) return null
  if (seconds < 60) return words.seconds(Number(seconds.toFixed(1)))
  if (seconds < 3600) return words.minutes(Math.floor(seconds / 60), Math.round(seconds % 60))
  return words.hours(Math.floor(seconds / 3600), Math.floor((seconds % 3600) / 60))
}

function statusOf(words, output) {
  if (output.errors.length > 0) return [words.ended, 'bad']
  return output.terminated ? [words.done, 'good'] : [words.unfinished, 'warn']
}

function summary(words, output) {
  const { thermo, optimization, homo, lumo, jobs, imaginary } = output
  const [status, tone] = statusOf(words, output)
  const prefix = output.reference && output.reference !== 'R' ? output.reference : ''
  const method = [output.method && prefix + output.method, output.basis].filter(Boolean).join(' / ')
  const charge = [output.charge, output.multiplicity].filter((value) => value !== null).join(', ')
  // A transition state has one imaginary frequency, a minimum none.
  const expected = imaginary === (jobs.includes('ts') ? 1 : 0)
  return section(
    words.summary,
    facts([
      [words.status, status, tone],
      [words.formula, output.atoms && formulaOf(output.atoms)],
      [words.method, method],
      [words.jobs, jobs.join(', ')],
      [words.chargeMultiplicity, charge],
      [words.scfEnergy, hartree(output.energy), 'strong'],
      [words.zpe, hartree(thermo?.zpe ?? null)],
      [words.enthalpy, hartree(thermo?.enthalpy ?? null)],
      [words.freeEnergy, hartree(thermo?.freeEnergy ?? null)],
      [words.temperature, thermo?.temperature ? `${thermo.temperature} K` : null],
      [
        words.imaginary,
        imaginary === null ? null : String(imaginary),
        imaginary === null || expected ? null : 'warn',
      ],
      [words.homo, orbital(homo)],
      [words.lumo, orbital(lumo)],
      [
        words.gap,
        homo === null || lumo === null ? null : `${((lumo - homo) * HARTREE_IN_EV).toFixed(2)} eV`,
      ],
      ['⟨S²⟩', output.s2 === null ? null : output.s2.toFixed(4)],
      [words.dipole, output.dipole === null ? null : `${output.dipole.toFixed(3)} D`],
      [
        words.convergence,
        optimization &&
          (optimization.converged ? words.converged : words.notConverged)(optimization.cycles),
        optimization && !optimization.converged ? 'warn' : null,
      ],
      [words.wallTime, duration(words, output.wallTime)],
      [
        words.program,
        `${output.program === 'orca' ? 'ORCA' : 'Gaussian'} ${output.version ?? ''}`.trim(),
      ],
      [words.route, output.route],
    ]),
    ...output.errors.map((error) => h('p', { class: 'error' }, error)),
    h('p', { class: 'hint' }, words.scfOnly),
  )
}

function convergencePanel(words, rows) {
  return section(
    words.convergence,
    h(
      'table',
      null,
      h(
        'thead',
        null,
        h(
          'tr',
          null,
          [words.item, words.value, words.threshold, ''].map((text) =>
            h('th', { scope: 'col' }, text),
          ),
        ),
      ),
      h(
        'tbody',
        null,
        rows.map(({ name, value, threshold, met }) =>
          h(
            'tr',
            null,
            h('td', null, name),
            h('td', null, value.toPrecision(3)),
            h('td', null, String(threshold)),
            h('td', { class: met ? 'good' : 'warn' }, met ? words.met : words.notMet),
          ),
        ),
      ),
    ),
  )
}

function excitedPanel(words, states) {
  const sticks = states.map(({ state, wavelength, strength }) => ({
    center: wavelength,
    intensity: strength,
    label: `${words.excitedState} ${state}: ${wavelength.toFixed(1)} nm, f = ${strength.toFixed(4)}`,
  }))
  const lines = states.map(({ energy, strength }) => ({ center: energy, intensity: strength }))
  const waves = states.map(({ wavelength }) => wavelength)
  const rows = states.map((state) =>
    h(
      'tr',
      null,
      h('td', null, String(state.state)),
      h('td', null, state.energy.toFixed(3)),
      h('td', null, state.wavelength.toFixed(1)),
      h('td', null, state.strength.toFixed(4)),
      h('td', null, state.symmetry ?? ''),
    ),
  )
  const chart = spectrumChart({
    label: words.excited,
    xLabel: words.wavelength,
    yLabel: words.strength,
    data: () => ({
      from: Math.max(10, Math.floor((Math.min(...waves) * 0.8) / 10) * 10),
      to: Math.ceil((Math.max(...waves) * 1.2) / 10) * 10,
      sticks,
      // A band is even in energy, not in wavelength.
      intensity: (at) => broaden(lines, EV_NM / at, UV_HALF_WIDTH, 'gaussian'),
    }),
    pick: (index) => {
      rows.forEach((row, at) => row.classList.toggle('on', at === index))
      rows[index].scrollIntoView({ block: 'nearest' })
      chart.select(index)
    },
  })
  return section(
    words.excited,
    chart.element,
    h(
      'div',
      { class: 'scroll' },
      h(
        'table',
        null,
        h(
          'thead',
          null,
          h(
            'tr',
            null,
            [words.excitedState, 'eV', 'nm', 'f', words.symmetry].map((text) =>
              h('th', { scope: 'col' }, text),
            ),
          ),
        ),
        h('tbody', null, rows),
      ),
    ),
  )
}

startPage((text, file, words, root, last, mount) => {
  const output = parseQcOutput(text)
  if (!output) throw new UnreadableError('notOutput')
  const points = output.path?.points ?? []
  const symbols = (output.atoms ?? points[0]?.atoms ?? []).map(({ symbol }) => symbol)
  const atoms = output.atoms && coordinatesOf(output.atoms)
  const path = points.length > 1 ? points.map((point) => coordinatesOf(point.atoms)) : null

  let chart = null
  let compare = null
  let vibrations = null
  const stage = createStage(words, {
    frameText: (index) => (path ? `${signed(points[index].energy, 6)} Eh` : ''),
    onModeEnd: () => vibrations?.clear(),
    onFrame: (index) => {
      chart?.mark(index)
      compare?.show(index)
    },
  })
  // A path ends at its result, except a reaction path and a scan, which are read from the start.
  const first = output.path?.kind === 'opt' ? points.length - 1 : 0
  const followed = last && last.name === file.name ? last.at() : null
  const frame = path && followed !== null ? Math.min(followed, path.length - 1) : first

  if (path) {
    const { kind, coordinate } = output.path
    const lowest = Math.min(...points.map(({ energy }) => energy))
    const titles = { opt: words.pathOpt, scan: words.pathScan, irc: words.pathIrc }
    const numbered = points.every(({ x }) => Number.isFinite(x))
    chart = lineChart({
      label: titles[kind],
      xLabel: coordinate ?? (kind === 'irc' ? words.reactionCoordinate : words.step),
      yLabel: words.relative,
      points: points.map(({ x, energy }, index) => ({
        x: numbered ? x : index + 1,
        y: (energy - lowest) * HARTREE_IN_KCAL,
      })),
      pick: stage.goTo,
    })
    chart.mark(frame)
    chart.title = titles[kind]
    compare = comparePanel(words, { symbols, frames: path }, frame)
  }
  if (atoms && output.vibrations.length > 0) {
    const modes = output.vibrations.map((vibration) => ({
      ...vibration,
      raman: null,
      displacements: Float32Array.from(vibration.displacements.flat()),
    }))
    vibrations = vibrationsPanel(words, output.vibrations, (index) =>
      stage.showMode(modes, index, atoms),
    )
  }
  const convergence = convergenceOf(text, output.program)
  const side = h('div', { class: 'side' }, summary(words, output))
  side.append(
    ...[
      chart && section(chart.title, chart.element),
      vibrations,
      output.excited.length > 0 && excitedPanel(words, output.excited),
      convergence.length > 0 && convergencePanel(words, convergence),
      compare?.element,
    ].filter(Boolean),
  )
  root.append(h('div', { class: 'main' }, stage.element), side)
  mount()
  if (symbols.length > 0) stage.show({ symbols, frames: path ?? [atoms] }, frame)
  else stage.none(words.noStructureYet)
  return {
    name: file.name,
    // Someone who watches the latest step of a running job goes on to watch the latest.
    at: () => (path && stage.frame === path.length - 1 ? Infinity : stage.frame),
    dispose: () => stage.viewer.dispose(),
  }
})
