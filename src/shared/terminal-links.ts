/**
 * File paths in what a terminal printed, as references a click can open. The patterns are adapted
 * from t3code's terminal-links.ts: https://github.com/pingdotgg/t3code
 *
 * MIT License
 * Copyright (c) 2026 T3 Tools Inc.
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 */

export interface TerminalPathLink<T> {
  /** What the path opens, as `resolve` gave it. */
  target: T
  /** The path as printed, without its quotes. */
  text: string
  start: number
  /** Exclusive. */
  end: number
}

// A path starts at `C:\`, `~/`, `./`, `../` or `/`, or is a name with a separator after it. A bare
// `name.ext` counts only with a line after it, so prose and `host:port` stay words.
const PATH = new RegExp(
  [
    String.raw`(?:(?<![\p{L}\p{N}])[A-Za-z]:[\\/]|(?<![\p{L}\p{M}\p{N}._$+@\\/-])(?:~[\\/]|\.{1,2}[\\/]|\/))[^\s"'\u0060<>|\uFF0C\u3002\uFF1B\uFF01\uFF1F\u201C\u201D]+`,
    String.raw`(?<![\p{L}\p{M}\p{N}._$+@\\/-])[\p{L}\p{M}\p{N}._$+@-]+` +
      String.raw`(?:(?:[\\/](?:[\p{L}\p{M}\p{N}._$+@-]|\([\p{L}\p{M}\p{N}._-]+\)(?=[\\/])|\[{1,2}[\p{L}\p{M}\p{N}._-]+\]{1,2})+)+|\.\p{L}[\p{L}\p{M}\p{N}_-]*(?=:\d|\(\d+,\d|#L\d))` +
      String.raw`(?:\(\d+(?:,\d+)?\)|#L\d+(?:-L?\d+)?|:\d+(?:-\d+|:\d+)?)?`,
  ].join('|'),
  'gu',
)
const QUOTED =
  /(?<![\p{L}\p{N}])(["'`])(?<path>(?=\S)[^\r\n"'`]*[^\s"'`])\1(?<position>(?::\d+){0,2})/gu
const PATH_LIKE = /[\\/]|\.[\p{L}\p{N}_-]+(?::\d+){0,2}$/u
// Compilers end `file:line:col:` with a colon.
const TRAILING = /[.,;:!?\u3002\uFF0C\uFF1B\uFF1A\uFF01\uFF1F\u3001]+$/u
// `redis://host/0`, and the tail of `git@github.com:acme/widgets.git`.
const NOT_PATHS = [
  /(?<![A-Za-z\d+.-])[A-Za-z][A-Za-z\d+.-]+:\/\/[^\s"'`<>]+/gu,
  /(?<![\w.@-])[\w.-]+@[\w.-]+:[^\s"'`<>]+/gu,
]
const PAIRS = [
  ['(', ')'],
  ['[', ']'],
  ['{', '}'],
  ['\uFF08', '\uFF09'],
] as const
// `src/a.ts(12,3)`, as the TypeScript compiler writes a position.
const PAREN_POSITION = /^(.*\.[\p{L}\p{N}_-]+)\((\d+)(?:,(\d+))?\)$/u

const count = (text: string, char: string): number => text.split(char).length - 1

/** Leaves off a sentence's punctuation and the closing bracket of one opened before the path. */
function trimEnd(raw: string): string {
  let text = raw
  for (;;) {
    const before = text
    text = text.replace(TRAILING, '')
    for (const [open, close] of PAIRS) {
      if (text.endsWith(close) && count(text, close) > count(text, open)) text = text.slice(0, -1)
    }
    if (text === before) return text
  }
}

function reference(text: string): string {
  const paren = PAREN_POSITION.exec(text)
  if (!paren) return text
  return `${paren[1]}:${paren[2]}${paren[3] ? `:${paren[3]}` : ''}`
}

/**
 * The paths in a line that `resolve` knows, in order. `resolve` takes the path with its position as
 * `path:line:col`. A quoted run that names nothing leaves its words to be tried on their own.
 */
export function terminalPathLinks<T>(
  line: string,
  resolve: (reference: string) => T | null,
): TerminalPathLink<T>[] {
  const taken: { start: number; end: number }[] = NOT_PATHS.flatMap((pattern) =>
    [...line.matchAll(pattern)].map((m) => ({ start: m.index, end: m.index + m[0].length })),
  )
  const links: TerminalPathLink<T>[] = []
  const add = (text: string, written: string, start: number, end: number): void => {
    if (!text || taken.some((range) => start < range.end && range.start < end)) return
    const target = resolve(written)
    if (target === null) return
    links.push({ target, text, start, end })
    taken.push({ start, end })
  }
  for (const match of line.matchAll(QUOTED)) {
    const path = match.groups!.path!
    const position = match.groups!.position!
    if (!PATH_LIKE.test(path)) continue
    const start = match.index + 1
    // A position after the quotes spans the closing one.
    const end = start + path.length + (position ? position.length + 1 : 0)
    add(path, reference(path) + position, start, end)
  }
  for (const match of line.matchAll(PATH)) {
    const text = trimEnd(match[0])
    add(text, reference(text), match.index, match.index + text.length)
  }
  return links.sort((a, b) => a.start - b.start)
}

/** A terminal buffer's line and cell, as xterm.js gives them. */
export interface TerminalCell {
  getChars(): string
  getWidth(): number
}
export interface TerminalLine {
  readonly isWrapped: boolean
  readonly length: number
  getCell(column: number): TerminalCell | undefined
}

/** Where a character is drawn, 0-based. */
export interface TerminalPlace {
  row: number
  column: number
  /** Two cells for a wide character. */
  width: number
}

/** Rows read above and below the one asked for, so one endless line costs a hover little. */
const WRAPPED_ROWS = 12

/** The line `row` is part of, joined over the rows it wrapped to, and where each character is. */
export function wrappedTerminalLine(
  row: number,
  lineAt: (row: number) => TerminalLine | undefined,
): { text: string; places: TerminalPlace[] } | null {
  if (!lineAt(row)) return null
  let first = row
  while (first > 0 && row - first < WRAPPED_ROWS && lineAt(first)?.isWrapped) first--
  let text = ''
  const places: TerminalPlace[] = []
  for (let at = first; at <= row + WRAPPED_ROWS; at++) {
    const line = lineAt(at)
    if (!line) break
    const continued = lineAt(at + 1)?.isWrapped === true
    let end = line.length
    // A wide character that did not fit leaves the row's last cell empty.
    if (
      continued &&
      !line.getCell(end - 1)?.getChars() &&
      line.getCell(end - 1)?.getWidth() !== 0
    ) {
      end--
    }
    for (let column = 0; column < end; column++) {
      const cell = line.getCell(column)
      const width = cell?.getWidth() ?? 0
      // The second cell of a wide character.
      if (!cell || width === 0) continue
      const chars = cell.getChars() || ' '
      for (let unit = 0; unit < chars.length; unit++) places.push({ row: at, column, width })
      text += chars
    }
    if (!continued) break
  }
  return { text, places }
}
