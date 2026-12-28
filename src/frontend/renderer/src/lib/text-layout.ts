// What the settings set on the page that changes how high text is laid out.
const LAYOUT_ATTRIBUTES = [
  'data-ui-size',
  'data-text-size',
  'data-code-size',
  'data-theme',
  'data-installed-theme',
  'style',
]

/** Calls `changed` when other sizes, fonts or another theme lay the thread's items out anew. */
export function onTextLayoutChange(changed: () => void): () => void {
  const observer = new MutationObserver(changed)
  observer.observe(document.documentElement, {
    attributes: true,
    attributeFilter: LAYOUT_ATTRIBUTES,
  })
  return () => observer.disconnect()
}
