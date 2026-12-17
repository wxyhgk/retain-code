// Escapes a chunk's non-ASCII characters where that makes its source smaller in memory. V8 keeps
// a script's source as long as any of its functions may still be compiled, with two bytes for
// every character once a single one is outside Latin-1, so a few characters double a large chunk.
// It runs on minified chunks, where such characters are left only in strings, templates and
// regular expressions, which read `\uXXXX` as the character itself.

import type { Plugin } from 'vite'

const NON_ASCII = /(\\*)([^\0-\x7f])/g

/** The code with every UTF-16 unit outside ASCII as an escape of it. */
export function escapeNonAscii(code: string): string {
  return code.replace(NON_ASCII, (_, slashes: string, unit: string) => {
    const escape = `\\u${unit.charCodeAt(0).toString(16).padStart(4, '0')}`
    // A backslash before the character escapes it to itself; before the escape it would undo it.
    return (slashes.length % 2 === 1 ? slashes.slice(1) : slashes) + escape
  })
}

export function asciiChunks(): Plugin {
  return {
    name: 'kettu:ascii-chunks',
    generateBundle: {
      // After the notices, which read the chunks but do not change them.
      order: 'post',
      handler(_, bundle) {
        for (const output of Object.values(bundle)) {
          if (output.type !== 'chunk') continue
          const escaped = escapeNonAscii(output.code)
          if (escaped.length < output.code.length * 2) output.code = escaped
        }
      },
    },
  }
}
