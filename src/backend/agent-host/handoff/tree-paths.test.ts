import { describe, expect, it } from 'vitest'
import { isInnerLink, isSafePath, LINK, unfitEntries, type TreeEntry } from './tree-paths'

const entry = (path: string, mode = '100644', oid = 'a'.repeat(40)): TreeEntry => ({
  path,
  mode,
  oid,
  size: 1,
})

describe('paths of a tree that may be written', () => {
  it.each([
    '../a',
    'a/../../b',
    '/etc/passwd',
    'a//b',
    './a',
    '',
    'a\\b',
    '..\\a',
    '\\\\server\\share',
    'a\u0000b',
    'a\nb',
    '.git/config',
    'sub/.git/hooks/post-checkout',
    '.GIT/config',
    '.git./config',
    '.git /config',
    'git~1/config',
    '.g\u200cit/config',
    '.git::$INDEX_ALLOCATION/config',
    'con',
    'AUX.c',
    'dir/nul.txt',
    'com1',
    'x'.repeat(256),
    'bad\ufffdname',
  ])('refuses %j', (path) => {
    expect(isSafePath(path, false)).toBe(false)
  })

  it.each(['C:/x', 'c:x', 'a:b', 'what?', 'dot.', 'space '])('refuses %j on Windows', (path) => {
    expect(isSafePath(path, true)).toBe(false)
  })

  it.each([
    'a',
    'src/[id]/page.tsx',
    '.gitignore',
    '.github/x.yml',
    'console.ts',
    'a..b/c d',
    '\u4e2d\u6587',
  ])('takes %j', (path) => {
    expect(isSafePath(path, true)).toBe(true)
  })

  it('tells links that stay from those that leave', () => {
    expect(isInnerLink('a/b', '../c')).toBe(true)
    expect(isInnerLink('a/b', 'c/d')).toBe(true)
    for (const target of [
      '../../c',
      '/etc',
      'c/../../../d',
      'link/../../c',
      'link/../c',
      'C:/x',
      '..\\..\\x',
      '../.git/x',
      '',
    ]) {
      expect(isInnerLink('a/b', target)).toBe(false)
    }
  })

  it('finds names a disk takes for one, a link out, and files under a link', () => {
    const inner = 'b'.repeat(40)
    const outer = 'c'.repeat(40)
    const links = new Map([
      [inner, 'src'],
      [outer, '../out'],
    ])
    const unfit = unfitEntries(
      [
        entry('src/a.ts'),
        entry('src/b.ts'),
        entry('SRC/c.ts'),
        entry('Read.md'),
        entry('read.md'),
        entry('caf\u00e9'),
        entry('cafe\u0301'),
        entry('in', LINK, inner),
        entry('in/x'),
        entry('out', LINK, outer),
        entry('odd', '100600'),
      ],
      links,
      false,
    )
    expect([...unfit]).toEqual([
      ['SRC/c.ts', 'name'],
      ['read.md', 'name'],
      ['cafe\u0301', 'name'],
      ['in/x', 'name'],
      ['out', 'link'],
      ['odd', 'name'],
    ])
  })
})
