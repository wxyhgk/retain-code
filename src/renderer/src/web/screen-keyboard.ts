// An on-screen keyboard covers the page instead of shrinking it: only the visual viewport gets
// shorter, and the browser may move it down the page to show the field. This tells
// styles/screen-keyboard.css the part of the page left in view, so what fills the screen fits it.

/** Below this, the difference is a browser's bar coming or going, not a keyboard, in px. */
const SHORTEST_KEYBOARD = 40

export function watchScreenKeyboard(): void {
  const viewport = window.visualViewport
  if (!viewport || navigator.maxTouchPoints === 0) return
  const root = document.documentElement
  let frame = 0

  const measure = () => {
    frame = 0
    // A pinch makes the visual viewport smaller too, by its scale.
    const height = Math.round(viewport.height * viewport.scale)
    if (root.clientHeight - height < SHORTEST_KEYBOARD) {
      delete root.dataset.screenKeyboard
      root.style.removeProperty('--visible-top')
      root.style.removeProperty('--visible-height')
      return
    }
    // Zoomed in, the offset is where the user looks, and the page must not follow it.
    const top = viewport.scale > 1.01 ? 0 : Math.max(0, Math.round(viewport.offsetTop))
    root.style.setProperty('--visible-top', `${top}px`)
    root.style.setProperty('--visible-height', `${height}px`)
    root.dataset.screenKeyboard = ''
  }
  const later = () => {
    frame ||= requestAnimationFrame(measure)
  }

  viewport.addEventListener('resize', later)
  viewport.addEventListener('scroll', later)
  window.addEventListener('resize', later)
  later()
}
