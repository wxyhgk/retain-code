// Pages a terminal's command opens, such as the sign-in page of `gh auth login --web`, on a
// computer without a screen: `BROWSER` names a script that writes the address into the terminal as
// a private escape sequence, and the host hands it to the computer the user types from.
// The idea is T3 Code's (MIT): https://github.com/pingdotgg/t3code/pull/44437

import { chmod, mkdir, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Platform } from '@shared/platform'

const START = '\x1b]7717;'
const MAX_SEQUENCE = 8192

/** The variable that proves a sequence comes from a program of this terminal, not from a file. */
export const PAGE_TOKEN = 'KETTU_PAGE_TOKEN'

// Always prints the address: nothing tells the script whether a page was shown. tmux and screen
// drop sequences they do not know, so nothing is written inside them.
const SCRIPT = `#!/bin/sh
# Written by RetainCode: opens a page in the RetainCode that shows this terminal.
case $1 in
  http://* | https://*)
    if [ -n "$${PAGE_TOKEN}" ] && [ -z "$TMUX$STY" ]; then
      { printf '\\033]7717;%s;%s\\007' "$${PAGE_TOKEN}" "$1" > /dev/tty; } 2> /dev/null
    fi
    ;;
esac
printf 'Open this page: %s\\n' "$1" >&2
`

/**
 * Writes the script into the data folder and returns its path; null on a computer that has a
 * browser of its own to open, and where programs that split `BROWSER` into words would break the
 * path. macOS and Windows are left out: programs there take `BROWSER` for an app's name.
 */
export async function writePageOpener(
  platform: Platform,
  env: Readonly<Record<string, string | undefined>>,
  dataDir: string,
): Promise<string | null> {
  if (platform !== 'linux' || env.DISPLAY || env.WAYLAND_DISPLAY) return null
  const folder = join(dataDir, 'bin')
  const path = join(folder, 'kettu-open-page')
  if (!/^[\w./@+-]+$/.test(path)) return null
  await mkdir(folder, { recursive: true, mode: 0o700 })
  // Renamed into place, so a program that starts it meanwhile never reads half a script.
  const next = `${path}.${process.pid}`
  await writeFile(next, SCRIPT, { mode: 0o700 })
  await chmod(next, 0o700)
  await rename(next, path)
  return path
}

/** The page a sequence's text names, or null when it is not a web address. */
function pageAddress(text: string): string | null {
  // eslint-disable-next-line no-control-regex
  if (/[\x00-\x20\x7f]/.test(text)) return null
  const url = URL.parse(text)
  return url && (url.protocol === 'http:' || url.protocol === 'https:') ? url.href : null
}

/** Finds the pages the script asks for in a terminal's output, by the terminal's own token. */
export class PageScanner {
  private carry = ''

  constructor(private readonly token: string) {}

  reset(): void {
    this.carry = ''
  }

  /** The pages asked for in a chunk; a sequence split across chunks counts once it ends. */
  scan(chunk: string): string[] {
    if (!this.carry && !chunk.includes('\x1b')) return []
    const text = this.carry + chunk
    this.carry = ''
    const pages: string[] = []
    let at = text.indexOf(START)
    while (at >= 0) {
      const from = at + START.length
      const end = text.indexOf('\x07', from)
      if (end < 0) {
        if (text.length - at <= MAX_SEQUENCE) this.carry = text.slice(at)
        return pages
      }
      const body = text.slice(from, end)
      if (body.startsWith(`${this.token};`)) {
        const page = pageAddress(body.slice(this.token.length + 1))
        if (page) pages.push(page)
      }
      at = text.indexOf(START, end)
    }
    const escape = text.lastIndexOf('\x1b')
    if (escape >= 0 && START.startsWith(text.slice(escape))) this.carry = text.slice(escape)
    return pages
  }
}
