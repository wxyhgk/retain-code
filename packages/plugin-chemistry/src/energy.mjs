// The editor of `.energy` files: the levels of each path as a table and the diagram beside it.
import { h } from './dom.mjs'
import { startEditor } from './edit-page.mjs'
import { energyPlot } from './energy-plot.mjs'
import {
  changeLine,
  energyValue,
  insertLine,
  isLevelName,
  optionLine,
  pathsOf,
  readEnergyText,
  writeEnergyText,
} from './energy-text.mjs'

const UNDO_STEPS = 200

startEditor((file, words) => {
  const { readOnly } = file
  let lines = readEnergyText(file.text)
  const past = []
  const plot = h('div', { class: 'plot' })
  const side = h('div', { class: 'side' })
  const undoButton = h('button', { type: 'button', onclick: undo, disabled: true }, words.undo)

  function draw() {
    const paths = pathsOf(lines).map(({ heading, levels }) => ({
      name: heading?.name ?? '',
      levels: levels
        .filter(({ name, energy }) => name !== '' && energyValue(energy) !== null)
        .map(({ name, energy }) => ({
          name,
          value: energyValue(energy),
          shown: energy.replace(/^[-–]/, '−').replace(/^\+/, ''),
        })),
    }))
    const title = optionLine(lines, 'title')?.value ?? ''
    const axis = optionLine(lines, 'axis')?.value ?? ''
    const picture = energyPlot({ title, axis, paths }, words)
    plot.replaceChildren(
      picture
        ? h('figure', null, picture, title ? h('figcaption', null, title) : null)
        : h(
            'div',
            { class: 'message' },
            h('strong', null, words.noLevels),
            h('p', null, words.noLevelsHint),
          ),
    )
  }

  /** Keeps the text as it was, once for a run of changes to one field. */
  function remember(what) {
    if (what !== null && past.at(-1)?.what === what) return
    past.push({ text: writeEnergyText(lines), what })
    if (past.length > UNDO_STEPS) past.shift()
    undoButton.disabled = false
  }
  function changed() {
    window.kettuEditor.change(writeEnergyText(lines))
    draw()
  }
  function undo() {
    const last = past.pop()
    if (!last) return
    lines = readEnergyText(last.text)
    changed()
    fill()
  }
  /** Changes the rows, then shows them with the focus in the name of `focused`. */
  function restructure(change) {
    remember(null)
    const focused = change()
    changed()
    fill(focused)
  }

  const textField = (value, label, props) =>
    h('input', {
      type: 'text',
      value,
      readonly: readOnly,
      'aria-label': label,
      autocomplete: 'off',
      spellcheck: 'false',
      ...props,
    })

  /** A field that writes into its line; `refuse` says what is wrong with a value, if anything. */
  function lineField(line, key, label, refuse, props) {
    const input = textField(line[key], label, {
      class: line.text === '' ? null : 'flagged',
      ...props,
    })
    const check = () => {
      const problem = refuse?.(input.value.trim()) ?? ''
      input.setCustomValidity(problem)
      input.title = problem
      return problem
    }
    check()
    input.addEventListener('input', () => {
      const problem = check()
      if (problem !== '' && problem !== words.energyMissing) return
      remember(input)
      changeLine(line, { [key]: input.value.trim() })
      changed()
    })
    return input
  }

  function optionField(kind, label, placeholder) {
    const input = textField(optionLine(lines, kind)?.value ?? '', label, { placeholder })
    input.addEventListener('input', () => {
      remember(input)
      const value = input.value.trim()
      const line = optionLine(lines, kind)
      if (line) changeLine(line, { value })
      else insertLine(lines, 0, { kind, value })
      changed()
    })
    return h('label', { class: 'field line' }, h('span', null, label), input)
  }

  const refuseName = (name) =>
    name === '' ? words.nameMissing : isLevelName(name) ? '' : words.nameRefused
  const refuseEnergy = (energy) =>
    energy === '' ? words.energyMissing : energyValue(energy) === null ? words.energyRefused : ''

  function addLevel({ heading, levels }, after = levels.at(-1) ?? heading) {
    restructure(() =>
      insertLine(lines, after ? lines.indexOf(after) + 1 : lines.length, {
        kind: 'level',
        name: '',
        energy: '',
      }),
    )
  }

  /** Enter goes down the column, and past the last level adds one. */
  function nextRow(event, path, index, column) {
    if (event.key !== 'Enter' || event.isComposing || event.keyCode === 229 || readOnly) return
    event.preventDefault()
    const row = event.currentTarget.closest('tr').nextElementSibling
    if (row) row.querySelectorAll('input')[column].focus()
    else addLevel(path, path.levels[index])
  }

  function pathSection(path, index, count) {
    const { heading, levels } = path
    const rows = levels.map((level, at) => {
      const onkeydown = (column) => (event) => nextRow(event, path, at, column)
      const name = lineField(level, 'name', words.species, refuseName, { onkeydown: onkeydown(0) })
      const energy = lineField(level, 'energy', words.energy, refuseEnergy, {
        class: level.text === '' ? 'number' : 'number flagged',
        inputmode: 'decimal',
        onkeydown: onkeydown(1),
      })
      return h(
        'tr',
        null,
        h(
          'td',
          null,
          name,
          level.reference ? h('span', { class: 'hint' }, level.reference.trim()) : null,
        ),
        h('td', null, energy),
        readOnly
          ? null
          : h(
              'td',
              null,
              h(
                'button',
                {
                  type: 'button',
                  'aria-label': words.removeLevel(level.name || String(at + 1)),
                  onclick: () =>
                    restructure(() => {
                      lines.splice(lines.indexOf(level), 1)
                      return levels[at + 1] ?? levels[at - 1]
                    }),
                },
                '×',
              ),
            ),
      )
    })
    const title = words.pathNumber(index + 1)
    return h(
      'section',
      null,
      h(
        'div',
        { class: 'path-head' },
        h('i', { class: `swatch path-${index % 4}` }),
        heading
          ? lineField(heading, 'name', words.pathName, null, { placeholder: title })
          : h('h2', null, title),
        heading && count > 1 && !readOnly
          ? h(
              'button',
              {
                type: 'button',
                onclick: () =>
                  restructure(() => {
                    const gone = new Set([heading, ...levels])
                    lines = lines.filter((line) => !gone.has(line))
                  }),
              },
              words.removePath,
            )
          : null,
      ),
      rows.length > 0
        ? h(
            'table',
            { class: 'levels' },
            h(
              'thead',
              null,
              h(
                'tr',
                null,
                h('th', null, words.species),
                h('th', null, words.energy),
                readOnly ? null : h('th'),
              ),
            ),
            h('tbody', null, rows),
          )
        : null,
      readOnly
        ? null
        : h('button', { type: 'button', onclick: () => addLevel(path) }, words.addLevel),
    )
  }

  function fill(focused) {
    const paths = pathsOf(lines)
    const shown = paths.length > 0 ? paths : [{ heading: null, levels: [] }]
    side.replaceChildren(
      h(
        'section',
        null,
        optionField('title', words.title),
        optionField('axis', words.energyAxis, words.relativeEnergy),
      ),
      ...shown.map((path, index) => pathSection(path, index, shown.length)),
      ...(readOnly
        ? []
        : [
            h(
              'section',
              { class: 'fields' },
              h(
                'button',
                {
                  type: 'button',
                  onclick: () =>
                    restructure(() => insertLine(lines, lines.length, { kind: 'path', name: '' })),
                },
                words.addPath,
              ),
              undoButton,
            ),
          ]),
    )
    undoButton.disabled = past.length === 0
    if (!focused) return
    const order = shown.flatMap(({ heading, levels }) => [...(heading ? [heading] : []), ...levels])
    side.querySelectorAll('.path-head input, td:first-child input')[order.indexOf(focused)]?.focus()
  }

  draw()
  fill()
  return h('div', { class: 'page' }, h('div', { class: 'main' }, plot), side)
})
