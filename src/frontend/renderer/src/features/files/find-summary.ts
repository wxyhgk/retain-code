/** What a find bar says: how many matches there are and which one is shown, -1 for none. */
export interface FindSummary {
  total: number
  activeIndex: number
  /** There may be more: the file is still being read, or the matches reached their limit. */
  more: boolean
}

export const NO_MATCHES: FindSummary = { total: 0, activeIndex: -1, more: false }
