import { describe, expect, it } from 'vitest'
import { lineHunks, mergeLines } from './text-merge'

const merge = (base: string, mine: string, theirs: string) =>
  mergeLines([...base], [...mine], [...theirs])
const text = (base: string, mine: string, theirs: string) =>
  merge(base, mine, theirs)?.lines.join('')

describe('mergeLines', () => {
  it('keeps the changes of both sides in different places', () => {
    expect(merge('abcdefg', 'aBcdefg', 'abcdeFg')).toEqual({
      lines: [...'aBcdeFg'],
      taken: 1,
      clashes: 0,
    })
    expect(text('abcdef', 'bcdef', 'abcdefg')).toBe('bcdefg')
    expect(text('abcdef', 'xabcdef', 'abcf')).toBe('xabcf')
  })

  it('takes the same change once', () => {
    expect(merge('abc', 'aXc', 'aXc')).toEqual({ lines: [...'aXc'], taken: 0, clashes: 0 })
  })

  it('keeps the user’s text where both changed one place, and says so', () => {
    expect(merge('abcde', 'aXcde', 'aYcdE')).toEqual({ lines: [...'aXcdE'], taken: 1, clashes: 1 })
    expect(merge('ab', 'a1b', 'a2b')).toMatchObject({ lines: [...'a1b'], clashes: 1 })
    // Neighbouring lines count as one place.
    expect(merge('abcd', 'aXcd', 'abYd')).toMatchObject({ lines: [...'aXcd'], clashes: 1 })
  })

  it('does not repeat or lose a line when one change spans several of the other side', () => {
    const merged = merge('abcdefgh', 'aXh', 'aBcdeFgh')
    expect(merged).toEqual({ lines: [...'aXh'], taken: 0, clashes: 1 })
  })

  it('handles files that were or become empty', () => {
    expect(mergeLines([''], [''], ['a', ''])).toEqual({ lines: ['a', ''], taken: 1, clashes: 0 })
    expect(mergeLines(['a', ''], ['a', 'b', ''], [''])).toMatchObject({ clashes: 1 })
  })

  it('gives each side back when the other changed nothing', () => {
    let seed = 7
    const next = (n: number) => (seed = (seed * 1103515245 + 12345) % 2 ** 31) % n
    const edit = (lines: string) =>
      [...lines].flatMap((c) => (next(4) ? [c] : next(2) ? [] : ['x', c])).join('')
    for (let round = 0; round < 200; round++) {
      const base = Array.from({ length: next(12) }, () => 'abc'[next(3)]).join('')
      const other = edit(base)
      expect(text(base, other, base)).toBe(other)
      expect(text(base, base, other)).toBe(other)
      expect(merge(base, other, other)).toMatchObject({ lines: [...other], clashes: 0 })
    }
  })

  it('refuses texts too far apart to compare', () => {
    const many = (prefix: string) => Array.from({ length: 11_000 }, (_, i) => `${prefix}${i}`)
    expect(mergeLines(many('a'), many('b'), many('a'))).toBeNull()
    expect(lineHunks(many('a'), many('b'))).toBeNull()
  })
})
