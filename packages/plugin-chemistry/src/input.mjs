// The form of a Gaussian input: route, title, charge and multiplicity. The rest is shown as it is
// written and never changed, and an input of another form is edited as text.
import { h } from './dom.mjs'
import { startEditor } from './edit-page.mjs'
import { readGaussianInput, replacePart, textOf } from './gaussian-input.mjs'

/** The lines shown of what the form keeps; a large geometry would slow the page. */
const SHOWN_LINES = 400

let fields = 0

/** Lines for a section, which a blank one would end. */
function sectionText(value, lineBreak) {
  const lines = value.split('\n').filter((line) => line.trim() !== '')
  return lines.length > 0 ? lines.join(lineBreak) : null
}

startEditor((file, words) => {
  const { readOnly } = file
  const lineBreak = /\r\n|\r|\n/.exec(file.text)?.[0] ?? '\n'
  const root = h('div', { class: 'form' })
  let source = file.text
  let index = 0

  const read = readGaussianInput(source)
  if (read.problem) showText(read.problem)
  else showForm()
  return root

  /** The input as plain text, with the way into the form once it can be read. */
  function showText(problem) {
    const reason = h('p', { class: 'hint', role: 'status' })
    const open = h('button', { type: 'button', onclick: showForm }, words.openForm)
    const check = (now) => {
      reason.textContent = now ? `${words.asText} ${words[now]}` : words.readable
      open.hidden = now !== undefined
    }
    const area = h('textarea', {
      class: 'whole',
      value: source.replaceAll(/\r\n|\r/g, '\n'),
      readonly: readOnly,
      spellcheck: 'false',
      wrap: 'off',
      'aria-label': words.inputText,
      oninput: () => {
        source = area.value.replaceAll('\n', lineBreak)
        window.kettuEditor.change(source)
        check(readGaussianInput(source).problem)
      },
    })
    check(problem)
    root.replaceChildren(h('div', { class: 'notice' }, reason, open), area)
  }

  /** A field of one part; `write` gives its text for the file, or null for what cannot stand there. */
  function partField(key, label, refused, control, write) {
    const id = `field-${(fields += 1)}`
    const problem = h('p', { class: 'refused', id: `${id}-problem`, role: 'alert' })
    control.id = id
    control.readOnly = readOnly
    control.addEventListener('input', () => {
      const text = write(control.value)
      const next = text === null ? null : replacePart(source, index, key, text)
      const reason = text === null ? refused : next === null ? words.otherInput : ''
      control.setCustomValidity(reason)
      problem.textContent = reason
      if (next === null) {
        control.setAttribute('aria-describedby', problem.id)
        control.setAttribute('aria-invalid', 'true')
        return
      }
      control.removeAttribute('aria-describedby')
      control.removeAttribute('aria-invalid')
      source = next
      window.kettuEditor.change(source)
    })
    return h('div', { class: 'part' }, h('label', { for: id }, label), control, problem)
  }

  function kept(title, place) {
    const lines = textOf(source, place)
      .replace(/^(?:[^\S\r\n]*(?:\r\n|\r|\n))+/, '')
      .trimEnd()
      .split(/\r\n|\r|\n/)
    if (lines.length === 1 && lines[0] === '') return null
    const more = lines.length - SHOWN_LINES
    return h(
      'section',
      null,
      h('h2', null, title),
      h('p', { class: 'hint' }, words.keptHint),
      h('pre', { tabindex: 0, 'aria-label': title }, lines.slice(0, SHOWN_LINES).join('\n')),
      more > 0 ? h('p', { class: 'hint' }, words.moreLines(more)) : null,
    )
  }

  function showForm() {
    const { jobs } = readGaussianInput(source)
    index = Math.min(index, jobs.length - 1)
    const job = jobs[index]
    const area = (key, rows) =>
      h('textarea', {
        value: textOf(source, job[key]).replaceAll(/\r\n|\r/g, '\n'),
        rows,
        spellcheck: 'false',
      })
    const number = (key) =>
      h('input', { type: 'text', inputmode: 'numeric', value: textOf(source, job[key]) })
    root.replaceChildren(
      ...[
        jobs.length > 1
          ? h(
              'section',
              null,
              h(
                'label',
                { class: 'field' },
                words.job,
                h(
                  'select',
                  {
                    value: String(index),
                    onchange: (event) => {
                      index = Number(event.target.value)
                      showForm()
                    },
                  },
                  jobs.map((_, at) =>
                    h('option', { value: String(at) }, words.of(at + 1, jobs.length)),
                  ),
                ),
              ),
            )
          : null,
        h(
          'section',
          null,
          partField('route', words.route, words.routeRefused, area('route', 3), (value) => {
            const text = sectionText(value, lineBreak)
            return text?.trimStart().startsWith('#') ? text : null
          }),
          job.title
            ? partField('title', words.title, words.titleRefused, area('title', 2), (value) =>
                sectionText(value, lineBreak),
              )
            : h('p', { class: 'hint' }, words.fromCheckpoint),
          job.charge
            ? h(
                'div',
                { class: 'pair' },
                partField('charge', words.charge, words.chargeRefused, number('charge'), (value) =>
                  /^\s*[+-]?\d+\s*$/.test(value) ? value.trim() : null,
                ),
                partField(
                  'multiplicity',
                  words.multiplicity,
                  words.multiplicityRefused,
                  number('multiplicity'),
                  (value) => (/^\s*0*[1-9]\d*\s*$/.test(value) ? value.trim() : null),
                ),
              )
            : null,
        ),
        kept(words.beforeRoute, job.before),
        kept(words.geometry, job.rest),
      ].filter(Boolean),
    )
  }
})
