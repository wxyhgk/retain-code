// Finding in a workbook: every cell whose shown text holds the words, sheet by sheet.

import { foldText } from '@shared/search-fold'
import type { SheetData } from './sheet-data'
import { cellText } from './sheet-layout'

export interface CellMatch {
  /** The sheet's place among those shown. */
  sheet: number
  row: number
  col: number
}

/** The most matches kept; the count says there are more. */
const MAX_MATCHES = 10_000
/** How long a slice of the search may hold the page, and how often it reports. */
const SLICE_MS = 8
const REPORT_MS = 150
/** Cells read between two looks at the clock. */
const CELLS = 256

/** The words as cells are matched against them. */
export const sheetNeedle = (query: string): string => foldText(query)

export const cellHolds = (text: string | null, needle: string): boolean =>
  text !== null && foldText(text).includes(needle)

/** Every match in order, a short slice of time after another; a hidden row or column has none. */
function* matches(sheets: readonly SheetData[], needle: string): Generator<CellMatch | null> {
  let read = 0
  for (const [index, sheet] of sheets.entries()) {
    for (let row = 0; row < sheet.rows; row++) {
      if (sheet.rowHeights?.[row] === 0) continue
      const end = sheet.rowStart[row + 1]!
      for (let cell = sheet.rowStart[row]!; cell < end; cell++) {
        const col = sheet.cellCol[cell]!
        const shown = sheet.colWidths?.[col] !== 0
        if (shown && cellHolds(cellText(sheet, cell), needle)) yield { sheet: index, row, col }
        if (++read % CELLS === 0) yield null
      }
    }
  }
}

/**
 * Searches the sheets without holding up the page. `report` gets all the matches so far, and
 * whether there may be more; the result stops the search.
 */
export function searchSheets(
  sheets: readonly SheetData[],
  needle: string,
  report: (found: readonly CellMatch[], state: { done: boolean; more: boolean }) => void,
): () => void {
  const found: CellMatch[] = []
  const reader = matches(sheets, needle)
  let timer: ReturnType<typeof setTimeout> | undefined
  let reported = performance.now()
  const slice = () => {
    const start = performance.now()
    while (found.length < MAX_MATCHES) {
      const next = reader.next()
      if (next.done) return report(found, { done: true, more: false })
      if (next.value) found.push(next.value)
      else if (performance.now() - start > SLICE_MS) break
    }
    if (found.length >= MAX_MATCHES) return report(found, { done: true, more: true })
    if (performance.now() - reported > REPORT_MS) {
      reported = performance.now()
      report(found, { done: false, more: true })
    }
    timer = setTimeout(slice)
  }
  timer = setTimeout(slice)
  return () => clearTimeout(timer)
}
