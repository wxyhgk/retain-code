/** The composer drawn in `pane`, passing over those of the sessions kept behind it. */
export function shownComposer(pane: Element | null): HTMLElement | null {
  const all = [...(pane?.querySelectorAll<HTMLElement>('.cm-content') ?? [])]
  return all.find((el) => !el.closest('[inert]') && el.checkVisibility?.() !== false) ?? null
}
