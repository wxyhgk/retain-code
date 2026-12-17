// What the pages that edit a file's text share: waiting for the file, and the texts to show.
import { h } from './dom.mjs'
import { textsOf } from './text.mjs'

/** Calls `open(file, words)` with each version of the file; it gives back what the page shows. */
export function startEditor(open) {
  const app = document.getElementById('app')
  app.replaceChildren(h('div', { class: 'message' }, h('div', { class: 'waiting' })))
  window.kettuEditor.onOpen((file) => {
    document.documentElement.lang = file.locale
    app.replaceChildren(open(file, textsOf(file.locale)))
  })
}
