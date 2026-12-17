import { broaden, spectrumChart } from './charts.mjs'
import { h, numberField, section } from './dom.mjs'

const wavenumber = (value) => `${Math.abs(value).toFixed(1)}${value < 0 ? 'i' : ''}`

/**
 * The IR spectrum of a frequency job and the table of its modes. `show(index)` moves the atoms
 * along a mode, and null stops them.
 */
export function vibrationsPanel(words, vibrations, show) {
  let halfWidth = 10
  let scale = 1
  let selected = null
  const measured = vibrations.some(({ intensity }) => intensity !== null)
  // An imaginary frequency is no band of the spectrum; the table has it.
  const bands = vibrations.flatMap(({ frequency, intensity }, index) =>
    frequency > 0 && intensity !== null ? [{ index, frequency, intensity }] : [],
  )
  const top = Math.max(...vibrations.map(({ frequency }) => frequency), 0)

  const rows = vibrations.map(({ frequency, intensity, symmetry }, index) =>
    h(
      'tr',
      { class: frequency < 0 ? 'warn' : null },
      h(
        'td',
        null,
        h(
          'button',
          {
            type: 'button',
            'aria-pressed': 'false',
            'aria-label': `${words.mode} ${index + 1}, ${wavenumber(frequency)}`,
            onclick: () => choose(selected === index ? null : index),
          },
          String(index + 1),
        ),
      ),
      h('td', null, wavenumber(frequency)),
      h('td', null, intensity === null ? '' : intensity.toFixed(1)),
      h('td', null, symmetry ?? ''),
    ),
  )
  const buttons = rows.map((row) => row.querySelector('button'))

  const chart =
    measured &&
    spectrumChart({
      label: words.vibrations,
      xLabel: words.frequency,
      yLabel: words.intensity,
      data: () => {
        const sticks = bands.map(({ frequency, intensity, index }) => ({
          center: frequency * scale,
          intensity,
          label: `${words.mode} ${index + 1}: ${(frequency * scale).toFixed(1)}`,
        }))
        return {
          from: Math.max(4000, Math.ceil((top * scale * 1.03) / 500) * 500),
          to: 0,
          sticks,
          intensity: (at) => broaden(sticks, at, halfWidth, 'lorentzian'),
        }
      },
      pick: (band) => choose(bands[band].index, true),
    })

  const stop = h(
    'button',
    { type: 'button', hidden: true, onclick: () => choose(null) },
    words.stopMode,
  )

  function choose(index, reveal) {
    mark(index)
    if (reveal) buttons[index].scrollIntoView({ block: 'nearest' })
    show(index)
  }

  function mark(index) {
    selected = index
    buttons.forEach((button, at) => button.setAttribute('aria-pressed', String(at === index)))
    rows.forEach((row, at) => row.classList.toggle('on', at === index))
    stop.hidden = index === null
    if (chart) chart.select(index === null ? null : bands.findIndex((band) => band.index === index))
  }

  const panel = section(
    words.vibrations,
    h('p', { class: 'hint' }, measured ? words.vibrationHint : words.noIntensities),
    measured ? chart.element : null,
    h(
      'div',
      { class: 'fields' },
      measured
        ? numberField(words.halfWidth, { value: 10, min: 1, max: 200, step: 1 }, (value) => {
            halfWidth = value
            chart.redraw()
          })
        : null,
      measured
        ? numberField(words.scale, { value: 1, min: 0.5, max: 1.5, step: 0.001 }, (value) => {
            scale = value
            chart.redraw()
          })
        : null,
      stop,
    ),
    h(
      'div',
      { class: 'scroll' },
      h(
        'table',
        {
          onkeydown: (event) => {
            const by = { ArrowDown: 1, ArrowUp: -1 }[event.key]
            const at = buttons.indexOf(document.activeElement)
            if (!by || at < 0) return
            event.preventDefault()
            buttons[at + by]?.focus()
          },
        },
        h(
          'thead',
          null,
          h(
            'tr',
            null,
            [words.mode, words.frequency, words.intensity, words.symmetry].map((text) =>
              h('th', { scope: 'col' }, text),
            ),
          ),
        ),
        h('tbody', null, rows),
      ),
    ),
  )
  panel.clear = () => mark(null)
  return panel
}
