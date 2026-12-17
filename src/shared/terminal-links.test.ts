import { describe, expect, it } from 'vitest'
import { terminalPathLinks, wrappedTerminalLine, type TerminalLine } from './terminal-links'

const all = (line: string) => terminalPathLinks(line, (ref) => ref).map((link) => link.target)

describe('terminalPathLinks', () => {
  it.each([
    ['at src/a.ts:12:5', ['src/a.ts:12:5']],
    ['src/a.ts:12:5: error', ['src/a.ts:12:5']],
    ['src/a.ts(12,3): error TS1', ['src/a.ts:12:3']],
    ['C:\\work\\a.ts(4,1): error', ['C:\\work\\a.ts:4:1']],
    ['a.ts(4,1): error', ['a.ts:4:1']],
    ['(see /work/a.ts).', ['/work/a.ts']],
    ['in C:\\work\\src\\a.ts:3:1', ['C:\\work\\src\\a.ts:3:1']],
    ['open D:/work/a.ts', ['D:/work/a.ts']],
    ['./a.ts ../b/c.ts ~/d.ts', ['./a.ts', '../b/c.ts', '~/d.ts']],
    ['modified: app/(shop)/[id]/page.tsx', ['app/(shop)/[id]/page.tsx']],
    ['a.ts:12:const x', ['a.ts:12']],
    ['src/a.ts#L4-L9', ['src/a.ts#L4-L9']],
    ['\u89C1 docs/\u8BF4\u660E.md\u3002', ['docs/\u8BF4\u660E.md']],
    ['File "/work/my notes/a.py"', ['/work/my notes/a.py']],
    ["'my notes/a.md':7", ['my notes/a.md:7']],
    ['plain words, v1.2 and a.ts', []],
    ['https://example.com/a/b.ts redis://host/0', []],
    ['git@github.com:acme/widgets.git', []],
  ])('%s', (line, expected) => {
    expect(all(line)).toEqual(expected)
  })

  it('tries the words of a quoted run that names nothing', () => {
    const known = (ref: string) => (ref === 'src/a.ts' ? ref : null)
    const [link] = terminalPathLinks(`'open src/a.ts now'`, known)
    expect(link).toMatchObject({ text: 'src/a.ts', start: 6, end: 14 })
  })

  it('spans the closing quote when the line follows it', () => {
    expect(terminalPathLinks(`"a/b c.ts":7`, (ref) => ref)).toEqual([
      { target: 'a/b c.ts:7', text: 'a/b c.ts', start: 1, end: 12 },
    ])
  })
})

/** Rows of `cols` cells, where a wide character takes two. */
function buffer(rows: { cells: string[]; wrapped?: boolean }[]) {
  const lines = rows.map(({ cells, wrapped = false }): TerminalLine => {
    const drawn = cells.flatMap((chars): [string, number][] =>
      /[\u2E80-\u9FFF]/.test(chars)
        ? [
            [chars, 2],
            ['', 0],
          ]
        : [[chars, 1]],
    )
    return {
      isWrapped: wrapped,
      length: drawn.length,
      getCell: (x) => drawn[x] && { getChars: () => drawn[x]![0], getWidth: () => drawn[x]![1] },
    }
  })
  return (row: number) => lines[row]
}

describe('wrappedTerminalLine', () => {
  it('joins wrapped rows and places wide characters by their cells', () => {
    const lineAt = buffer([
      { cells: ['s', '/', '\u8BF4', ''] },
      { cells: ['\u660E', '.', 'm', 'd'], wrapped: true },
      { cells: ['x'] },
    ])
    for (const row of [0, 1]) {
      const line = wrappedTerminalLine(row, lineAt)!
      expect(line.text).toBe('s/\u8BF4\u660E.md')
      expect(line.places[2]).toEqual({ row: 0, column: 2, width: 2 })
      expect(line.places[3]).toEqual({ row: 1, column: 0, width: 2 })
      expect(line.places[4]).toEqual({ row: 1, column: 2, width: 1 })
    }
    expect(wrappedTerminalLine(9, lineAt)).toBeNull()
  })
})
