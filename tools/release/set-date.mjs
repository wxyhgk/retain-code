// @ts-check
// Names the next release by its day, such as 2026.12.22, or 2026.12.22.2 for a second one that day:
//
//   node tools/release/set-date.mjs [2026.12.22]
//   node tools/release/set-date.mjs --check 2026.12.22
//
// Without a date it takes today's. People see this name. The version in package.json stays Kettu's,
// which picks the plugins, daemon and updates that fit this build. --check changes nothing and fails
// when the checkout has another name, which a tag's build runs first.

import { readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = fileURLToPath(new URL('../..', import.meta.url))
const DATE = /^20\d\d\.(?:[1-9]|1[0-2])\.(?:[1-9]|[12]\d|3[01])(?:\.[1-9]\d*)?$/

/** @type {[file: string, places: RegExp[]][]} */
const PLACES = [
  ['src/common/shared/product.ts', [/(PRODUCT_RELEASE = ')([^']+)(')/]],
  [
    'electron-builder.yml',
    [/(\nbuildVersion: ')([^']+)(')/, /(\n {2}bundleShortVersion: ')([^']+)(')/],
  ],
]

const args = process.argv.slice(2)
const check = args[0] === '--check'
const today = new Date()
const name =
  args[check ? 1 : 0] ?? `${today.getFullYear()}.${today.getMonth() + 1}.${today.getDate()}`
if (!DATE.test(name)) throw new Error(`${name} is no release name such as 2026.12.22`)

for (const [file, places] of PLACES) {
  const target = path.join(ROOT, file)
  let text = await readFile(target, 'utf8')
  for (const place of places) {
    const found = place.exec(text)?.[2]
    if (!found) throw new Error(`${file} has no release name at ${place}`)
    if (check && found !== name) throw new Error(`${file} is ${found}, not ${name}`)
    text = text.replace(place, `$1${name}$3`)
  }
  if (!check) await writeFile(target, text)
}
console.log(name)
