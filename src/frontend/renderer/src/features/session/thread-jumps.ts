/** What a jump in the outline needs of the thread. */
export interface ThreadJumps {
  /**
   * Resolves with the rendered top-level item key once `key` (or the run/group holding it) is
   * rendered, or `undefined` if superseded, unmounted, or not rendered.
   */
  reveal(key: string): Promise<string | void>
  /**
   * Holds the rendering of older items and the loading of older pages while a jump's scroll
   * settles: either would prepend items and cut the scroll short. Returns an idempotent release
   * callback so overlapping or interrupted jumps cannot leak the hold.
   */
  hold(): () => void
}
