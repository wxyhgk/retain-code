// @ts-check
// Mends imports in the middle of a merge from upstream Kettu, whose files sit in other folders:
// settles the conflicts that are only import lines, and points imports of files that moved here at
// their new place.
//
//   node tools/upstream/imports.mjs <base>
//
// <base> is the commit both sides share. Prints what it could not settle.

import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'

const base = process.argv[2]
if (!base) throw new Error('usage: imports.mjs <base>')
/** @param {string[]} argv */
const git = (...argv) => execFileSync('git', argv, { encoding: 'utf8', maxBuffer: 1 << 30 })

/** @type {Map<string, string>} */
const moved = new Map()
/** @type {Map<string, string>} */
const origin = new Map()
for (const line of git(
  'diff',
  '-M40%',
  '-l30000',
  '--diff-filter=R',
  '--name-status',
  base,
  'HEAD',
).split('\n')) {
  const [, from, to] = line.split('\t')
  if (!from || !to) continue
  moved.set(from, to)
  origin.set(to, from)
}
/** @type {[string, string][]} */
const FOLDERS = [
  ...['agent-host', 'main', 'remote-host', 'terminal-host', 'plugin-host', 'device-host'].map(
    (n) => /** @type {[string, string]} */ ([`src/${n}/`, `src/backend/${n}/`]),
  ),
  ['src/renderer/', 'src/frontend/renderer/'],
  ['src/preload/', 'src/frontend/preload/'],
  ['src/shared/', 'src/common/shared/'],
  ['src/daemon/', 'src/server/daemon/'],
]
/** @param {string} file */
const here = (file) => {
  const known = moved.get(file)
  if (known) return known
  const folder = FOLDERS.find(([from]) => file.startsWith(from))
  return folder ? folder[1] + file.slice(folder[0].length) : file
}
/** @param {string} file */
const there = (file) => {
  const known = origin.get(file)
  if (known) return known
  const folder = FOLDERS.find(([, to]) => file.startsWith(to))
  return folder ? folder[0] + file.slice(folder[1].length) : file
}
const ENDS = ['', '.ts', '.tsx', '.mjs', '/index.ts', '/index.tsx']
/** @param {string} target */
const resolves = (target) =>
  ENDS.some((end) => /\.\w+$/.test(target + end) && existsSync(target + end))

/** Our spelling of a relative import, or null when it is right or unknown. @param {string} file @param {string} spec */
function mend(file, spec) {
  const bare = spec.replace(/\?.*$/, '')
  if (!bare.startsWith('.')) return null
  if (resolves(path.posix.join(path.posix.dirname(file), bare))) return null
  const target = path.posix.join(path.posix.dirname(there(file)), bare)
  for (const end of ENDS) {
    const ours = here(target + end)
    if (!existsSync(ours) || !/\.\w+$/.test(ours)) continue
    let to = path.posix.relative(path.posix.dirname(file), ours)
    if (!to.startsWith('.')) to = `./${to}`
    if (end) to = to.slice(0, to.length - path.posix.extname(to).length).replace(/\/index$/, '')
    return to + spec.slice(bare.length)
  }
  return null
}

const IMPORT = /^import\s+(?:(type)\s+)?(?:(\w+)\s*,?\s*)?(?:\{([^}]*)\}\s*)?from\s*'([^']+)'\s*$/
/** @param {string} text */
const statements = (text) =>
  text
    .split(/\n(?=import\b)/)
    .map((s) => s.trim())
    .filter(Boolean)

/** @param {string} file @param {string} ours @param {string} theirs @param {string} rest */
function joined(file, ours, theirs, rest) {
  /** @type {Map<string, Set<string>>} */
  const byModule = new Map()
  /** @type {string[]} */
  const plain = []
  for (const s of [...statements(ours), ...statements(theirs)]) {
    const m = IMPORT.exec(s)
    if (!m) return null
    const module = mend(file, m[4] ?? '') ?? m[4] ?? ''
    if (m[2] || !m[3]) {
      const line = s.replace(`'${m[4]}'`, `'${module}'`)
      if (!plain.includes(line)) plain.push(line)
      continue
    }
    const key = `${m[1] ? 'import type' : 'import'}|${module}`
    const names = byModule.get(key) ?? new Set()
    for (const n of (m[3] ?? '').split(',')) if (n.trim()) names.add(n.trim())
    byModule.set(key, names)
  }
  const lines = [...byModule].flatMap(([key, names]) => {
    const [how, module] = key.split('|')
    const left = [...names].filter((n) => {
      const local = (n.split(' as ').pop() ?? n).replace(/^type /, '')
      return (
        !new RegExp(`import[^']*[{,\\s]${local}[,\\s}][^']*from '`).test(rest) &&
        new RegExp(`\\b${local}\\b`).test(rest)
      )
    })
    return left.length ? [`${how} { ${left.join(', ')} } from '${module}'`] : []
  })
  return [...plain, ...lines].join('\n')
}

const changed = git('status', '--porcelain', '-uall')
  .split('\n')
  .filter((l) => l && !/^(?:D | D|DU)/.test(l))
  .map((l) => l.slice(3).split(' -> ').pop() ?? '')
  .filter((f) => /\.(?:[cm]?tsx?|mjs)$/.test(f) && existsSync(f))
let settled = 0
let mended = 0
for (const file of changed) {
  const was = readFileSync(file, 'utf8')
  const CONFLICT = /<<<<<<< [^\n]*\n([\s\S]*?)=======\n([\s\S]*?)>>>>>>> [^\n]*(?:\n|$)/g
  let text = was.replace(CONFLICT, (all, ours, theirs) => {
    const rest = was.replace(all, '')
    const out = joined(file, ours, theirs, rest)
    if (out === null) return all
    settled++
    return out ? `${out}\n` : ''
  })
  text = text.replace(
    /(\bfrom\s+|\bimport\s*\(\s*|\bimport\s+|\b(?:vi\.(?:mock|doMock|importActual|unmock)|importOriginal)(?:<[^\n]*?>)?\(\s*|\btypeof import\()'(\.[^'\n]*)'/g,
    (all, lead, spec) => {
      const to = mend(file, spec)
      if (!to) return all
      mended++
      return `${lead}'${to}'`
    },
  )
  if (text !== was) writeFileSync(file, text)
  const open = (text.match(/^<<<<<<< /gm) ?? []).length
  if (open) console.log(`${file}: ${open} conflicts left`)
}
console.log(`${settled} import conflicts settled, ${mended} imports mended`)
