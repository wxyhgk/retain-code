import { expect, test } from 'vitest'
import { deferChunks } from '../../../tools/build/lazy-chunks'

const run = (code: string): unknown => {
  const require = () => ({
    Thing: class {
      made = true
    },
  })
  return new Function('require', `${deferChunks(code)};return made`)(require)
}

test('a class of a lazy chunk is still made with new', () => {
  const load = 'const lazy = require("./chunks/lazy-x.cjs");'
  expect(run(`${load}const make = () => new lazy.Thing();const made = make().made`)).toBe(true)
  expect(run(`${load}const make = () => new lazy.Thing;const made = make().made`)).toBe(true)
})
