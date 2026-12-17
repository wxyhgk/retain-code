// What both pages share: waiting for the file, reading it, and saying why it cannot be shown.
import { h } from './dom.mjs'
import { UnreadableError } from './structure-files.mjs'
import { textsOf } from './text.mjs'

const app = document.getElementById('app')

function message(title, text, detail) {
  app.replaceChildren(
    h(
      'div',
      { class: 'message', role: 'status' },
      h('strong', null, title),
      text ? h('p', null, text) : null,
      detail ? h('code', null, detail) : null,
    ),
  )
}

/**
 * Calls `show(text, file, words, root)` with each version of the file; it draws into `root`. What
 * it returns is given to the next call, so a file that grows keeps what the user looks at.
 */
export function startPage(show) {
  let last = null
  app.replaceChildren(h('div', { class: 'message' }, h('div', { class: 'waiting' })))
  window.kettuEditor.onOpen((file) => {
    const words = textsOf(file.locale)
    document.documentElement.lang = file.locale
    if (last === null) message(words.reading)
    // Lets the line above be drawn before a large file keeps the page busy.
    setTimeout(() => {
      try {
        const text = new TextDecoder().decode(file.bytes)
        if (text.trim() === '') return fail(words.empty)
        const root = h('div', { class: 'page' })
        // In the page before it is filled, so that the canvas and the charts know their size.
        const shown = show(text, file, words, root, last, () => app.replaceChildren(root))
        last?.dispose()
        last = shown
      } catch (error) {
        const known = error instanceof UnreadableError
        fail(words.failed, known ? words[error.key] : null, known ? null : String(error.message))
      }
    }, 30)

    function fail(...what) {
      last?.dispose()
      last = null
      message(...what)
    }
  })
}
