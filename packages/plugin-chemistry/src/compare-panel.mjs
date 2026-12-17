import { perceiveBonds } from '../vendor/fast-mol.mjs'
import { alignStructures, changedBonds } from './compare.mjs'
import { h, numberField, section } from './dom.mjs'
import { atomsOf } from './structure-files.mjs'

/** The part that tells how the frame shown differs from another: the RMSD and the changed bonds. */
export function comparePanel(words, { symbols, frames }, start) {
  let reference = 0
  let shown = start
  const result = h('div')

  function draw() {
    if (reference === shown) {
      result.replaceChildren(h('p', { class: 'hint' }, words.sameFrame))
      return
    }
    const bonds = [reference, shown].map((index) => perceiveBonds(symbols, frames[index]))
    const {
      reference: before,
      aligned,
      rmsd,
    } = alignStructures(atomsOf(symbols, frames[reference]), atomsOf(symbols, frames[shown]))
    const changed = changedBonds(before, aligned, ...bonds)
    const name = (at) => `${symbols[at]}${at + 1}`
    result.replaceChildren(
      h('p', null, `${words.rmsd} ${rmsd.toFixed(4)} Å`),
      changed.length === 0
        ? h('p', { class: 'hint' }, words.noBondChange)
        : h(
            'table',
            null,
            h(
              'thead',
              null,
              h(
                'tr',
                null,
                [words.bond, words.before, words.after, 'Δ (Å)'].map((text) =>
                  h('th', { scope: 'col' }, text),
                ),
              ),
            ),
            h(
              'tbody',
              null,
              changed
                .slice(0, 50)
                .map((bond) =>
                  h(
                    'tr',
                    null,
                    h('td', null, `${name(bond.first)}-${name(bond.second)}`),
                    h('td', null, bond.before.toFixed(3)),
                    h('td', null, bond.after.toFixed(3)),
                    h('td', null, `${bond.delta > 0 ? '+' : ''}${bond.delta.toFixed(3)}`),
                  ),
                ),
            ),
          ),
    )
  }

  // While a path plays, a frame that is gone before it is drawn is not compared.
  let waiting = 0
  draw()
  return {
    element: section(
      words.compare,
      numberField(words.compareWith, { value: 1, min: 1, max: frames.length, step: 1 }, (value) => {
        reference = value - 1
        draw()
      }),
      result,
    ),
    show(index) {
      shown = index
      clearTimeout(waiting)
      waiting = setTimeout(draw, 80)
    },
  }
}
