// @ts-check
/**
 * One area's walk of the crowded layout check: the file's name is the walk's name for `--only`. It
 * opens each view, dialog and menu of its area in a `step`, which then looks for what sticks out.
 * `seed(name, ...args)` calls a function that src/frontend/renderer/src/smoke/seeds exports, on top
 * of the stores `seed.ts` filled; it runs again before each look, until another seed takes over.
 * @typedef {{
 *   page: import('playwright-core').Page
 *   step: (name: string, action: () => Promise<unknown>) => Promise<void>
 *   seed: (name: string, ...args: unknown[]) => Promise<void>
 *   folder: string
 * }} CrowdedContext
 * @typedef {(context: CrowdedContext) => Promise<void>} CrowdedWalk
 */
export {}
