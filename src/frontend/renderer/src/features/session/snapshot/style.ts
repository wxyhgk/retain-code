// The style sheet of a snapshot's file, with the built-in theme's tokens that it names written into
// it for light and for dark, since the file has no app around it that would set them.

import type { ThemeMode } from '@shared/themes'
import tokensCss from '@renderer/styles/tokens.css?raw'
import snapshotCss from './snapshot.css?raw'

const TOKEN = /var\((--[\w-]+)\)/g

function valuesOf(css: string, mode: ThemeMode): Map<string, string> {
  const start = css.indexOf(`\n[data-theme='${mode}'] {`)
  const block = css.slice(start, css.indexOf('\n}', start)).replace(/\/\*[\s\S]*?\*\//g, '')
  return new Map(
    Array.from(block.matchAll(/(--[\w-]+):\s*([^;]+);/g), ([, name, value]) => [
      name!,
      value!.replace(/\s+/g, ' ').trim(),
    ]),
  )
}

const MODES = { light: valuesOf(tokensCss, 'light'), dark: valuesOf(tokensCss, 'dark') }

/** A token's value in a mode, with the tokens it takes its own from followed. */
export function tokenValue(mode: ThemeMode, name: string): string {
  const value = MODES[mode].get(name) ?? MODES.light.get(name)
  if (value === undefined) throw new Error(`tokens.css has no ${name}`)
  return value.replace(TOKEN, (_, other: string) => tokenValue(mode, other))
}

function rootOf(mode: ThemeMode, names: readonly string[]): string {
  return `:root{${names.map((name) => `${name}:${tokenValue(mode, name)}`).join(';')}}`
}

export function snapshotStyle(): string {
  const css = snapshotCss
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\s+/g, ' ')
    .trim()
  const names = [...new Set(Array.from(css.matchAll(TOKEN), ([, name]) => name!))]
  // Paper is white whatever the screen is.
  const dark = `@media screen and (prefers-color-scheme:dark){${rootOf('dark', names)}}`
  return `${rootOf('light', names)}${dark}${css}`
}
