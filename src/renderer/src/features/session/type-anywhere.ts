import { useEffect, type RefObject } from 'react'
import { emitAppEvent } from '@renderer/app/events'
import { layerOpen } from '@renderer/app/shortcuts'
import { usePane } from '@renderer/features/split/pane-context'
import { deepActiveElement, eventOriginTarget } from '@renderer/lib/affect-popover'
import { isShortcutRecordingActive } from '@renderer/lib/shortcuts'

// After T3 Code's composerFocusRedirect and usePasteToFocusComposer (MIT), Copyright (c) 2026
// T3 Tools Inc., https://github.com/pingdotgg/t3code.

const EDITABLE = 'input, textarea, select, [contenteditable]:not([contenteditable="false"])'

/** Whether a key types a character. Space is left out: it scrolls the thread. */
function types(event: KeyboardEvent): boolean {
  if (event.isComposing || event.keyCode === 229) return false
  if (event.metaKey || event.ctrlKey || event.altKey) return false
  return event.key !== ' ' && [...event.key].length === 1
}

/**
 * Typing or pasting with the focus on the thread goes to its composer. The focus counts as the
 * thread's on its viewport, or on nothing after a press in it; a button, a field or a card of the
 * thread keeps its keys, and so does an open dialog or menu. A component of its own, so a pane
 * that takes the focus does not render the thread again.
 */
export function TypeAnywhere({
  viewport,
  sessionId,
}: {
  viewport: RefObject<HTMLElement | null>
  sessionId: string
}): null {
  const pane = usePane()
  const paneId = pane?.paneId ?? null
  const focused = pane?.focused ?? true
  useEffect(() => {
    if (!focused) return
    let pressed = false
    const onPointerDown = (event: PointerEvent) => {
      pressed = event.composedPath().includes(viewport.current as EventTarget)
    }
    const free = (event: Event) => {
      const view = viewport.current
      if (event.defaultPrevented || !view?.checkVisibility({ visibilityProperty: true }))
        return false
      const active = deepActiveElement()
      const here = active === view || (pressed && (!active || active === document.body))
      const target = eventOriginTarget(event)
      if (!here || (target instanceof Element && target.closest(EDITABLE))) return false
      return !view.closest('[inert]') && !layerOpen() && !isShortcutRecordingActive()
    }
    const toComposer = () => emitAppEvent({ kind: 'focus-composer', sessionId, paneId })
    // The browser types the character itself, into what has the focus once the key's listeners ran.
    const onKey = (event: KeyboardEvent) => {
      if (types(event) && free(event)) toComposer()
    }
    // Added anew for each key, so it runs after every other listener had its chance at the key.
    const last = () => {
      window.removeEventListener('keydown', onKey)
      window.addEventListener('keydown', onKey, { once: true })
    }
    const onPaste = (event: ClipboardEvent) => {
      if (!event.clipboardData?.types.length || !free(event)) return
      toComposer()
      const box = deepActiveElement()
      if (!box?.matches('.cm-content')) return
      event.preventDefault()
      // The composer's own paste takes it, with its files, images and long texts.
      box.dispatchEvent(
        new ClipboardEvent('paste', {
          clipboardData: event.clipboardData,
          bubbles: true,
          cancelable: true,
        }),
      )
    }
    document.addEventListener('pointerdown', onPointerDown, true)
    window.addEventListener('keydown', last, true)
    window.addEventListener('paste', onPaste)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true)
      window.removeEventListener('keydown', last, true)
      window.removeEventListener('keydown', onKey)
      window.removeEventListener('paste', onPaste)
    }
  }, [viewport, sessionId, paneId, focused])
  return null
}
