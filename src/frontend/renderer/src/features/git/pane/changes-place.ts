import { useEffect, useEffectEvent } from 'react'
import { changeEntryKey, type ChangedFile } from '@shared/git'
import { registerChanges } from '@renderer/stores/reading-places'

/** Offers which file is open in the list of changes, and opens the one somebody else is at. */
export function useChangesPlace(
  panel: string,
  projectPath: string,
  files: readonly ChangedFile[],
  expanded: ReadonlySet<string>,
  toggle: (key: string) => void,
): void {
  const last = [...expanded].at(-1)
  const path = files.find((file) => changeEntryKey(file) === last)?.path ?? null
  const open = useEffectEvent((wanted: string) => {
    const file = files.find((one) => one.path === wanted)
    if (!file) return
    const key = changeEntryKey(file)
    // One that is open further up is opened anew, which makes it the last.
    if (expanded.has(key)) toggle(key)
    toggle(key)
    requestAnimationFrame(() => {
      document
        .querySelector(`[data-file-entry="${CSS.escape(wanted)}"]`)
        ?.scrollIntoView({ block: 'nearest' })
    })
  })
  useEffect(
    () => registerChanges(panel, { projectPath, path, open }),
    // The list is offered again once its files are read, for who waits for one of them.
    [panel, projectPath, path, files],
  )
}
