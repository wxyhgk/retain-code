// @ts-check
// Carries upstream Kettu's changes to the large files that this repository keeps split into parts.
// Git cannot: to it the large file is deleted here. For every hunk of upstream's change this finds
// the part that holds the same lines, applies the hunk there, points `this.x` at the part that owns
// x, and adds the imports the new lines need. What it cannot place safely goes to a report.
//
//   node tools/upstream/route.mjs <base> <upstream> [report.md] [--only sessions] [--dry]
//
// <base> is the upstream commit merged last, <upstream> the one being merged. Run it in the middle
// of the merge, then settle the report by hand; type-checking finds what is left.

import { execFileSync } from 'node:child_process'
import { readdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'

/** Upstream's file, our facade, and the folder of its parts. */
const MODULES = [
  ['src/agent-host/sessions.ts', 'src/backend/agent-host/sessions'],
  ['src/agent-host/host.ts', 'src/backend/agent-host/host'],
  ['src/agent-host/acp/connection.ts', 'src/backend/agent-host/acp/connection'],
  ['src/agent-host/bots/manager.ts', 'src/backend/agent-host/bots/manager'],
  ['src/agent-host/validate.ts', 'src/backend/agent-host/validate'],
  ['src/agent-host/agents.ts', 'src/backend/agent-host/agent-manager'],
  ['src/agent-host/session-tools.ts', 'src/backend/agent-host/session-tools'],
  ['src/agent-host/workflow/engine.ts', 'src/backend/agent-host/workflow/engine'],
  ['src/remote-host/client.ts', 'src/backend/remote-host/client'],
]

const args = process.argv.slice(2)
const dry = args.includes('--dry')
const onlyAt = args.indexOf('--only')
const only = onlyAt < 0 ? null : args[onlyAt + 1]
const [base, upstream, reportFile] = args.filter(
  (arg, i) => !arg.startsWith('--') && (onlyAt < 0 || i !== onlyAt + 1),
)
if (!base || !upstream) throw new Error('usage: route.mjs <base> <upstream> [report.md]')

/** @param {string[]} argv */
const git = (...argv) =>
  execFileSync('git', argv, {
    encoding: 'utf8',
    maxBuffer: 1 << 30,
    stdio: ['ignore', 'pipe', 'ignore'],
  })

/** @param {string} rev @param {string} file */
function show(rev, file) {
  try {
    return git('show', `${rev}:${file}`).split('\n')
  } catch {
    return null
  }
}

/** Where a file of upstream's lives here. @type {Map<string, string>} */
const moved = new Map()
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
  if (from && to) moved.set(from, to)
}
const FOLDERS = [
  [
    /^src\/(agent-host|main|remote-host|terminal-host|plugin-host|device-host)\//,
    'src/backend/$1/',
  ],
  [/^src\/(renderer|preload)\//, 'src/frontend/$1/'],
  [/^src\/shared\//, 'src/common/shared/'],
  [/^src\/daemon\//, 'src/server/daemon/'],
]
/** @param {string} file */
export function here(file) {
  const known = moved.get(file)
  if (known) return known
  for (const [from, to] of FOLDERS) {
    if (/** @type {RegExp} */ (from).test(file))
      return file.replace(from, /** @type {string} */ (to))
  }
  return file
}

/** @param {string} line */
const norm = (line) =>
  line
    .trim()
    .replace(/\bthis\.(?:core|parts\.\w+|parts)\./g, 'this.')
    .replace(/^(?:export |private |protected |public )+/, '')
/** @param {string[]} lines */
const squash = (lines) =>
  lines
    .map(norm)
    .join('')
    .replace(/\s+/g, '')
    .replace(/,([)\]}])/g, '$1')

/** @typedef {{ at: number, from: number, count: number, lines: string[] }} Hunk */

/** @param {string} file @returns {Hunk[]} */
function hunksOf(file) {
  const out = []
  /** @type {Hunk | null} */
  let hunk = null
  for (const line of git('diff', '-U0', '--patience', base, upstream, '--', file).split('\n')) {
    const head = /^@@ -(\d+)(?:,(\d+))? \+(\d+)/.exec(line)
    if (head) {
      const count = head[2] === undefined ? 1 : Number(head[2])
      // Zero-based first line removed, or the line the new ones go before.
      hunk = { at: Number(head[3]), from: Number(head[1]) - (count ? 1 : 0), count, lines: [] }
      out.push(hunk)
    } else if (hunk && line.startsWith('+')) hunk.lines.push(line.slice(1))
  }
  return out
}

const DEFINES =
  /^ {2}(?:(?:private|protected|public|readonly|static|async|get|set|override|abstract) )*\*?(\w+)\??\s*(?:[(<:=]|$)/
const TOP =
  /^(?:export )?(?:default )?(?:abstract )?(?:async )?(?:function\*?|const|let|class|interface|type|enum) (\w+)/

/** Imports of a file: name to module. @param {string[]} lines */
function importsOf(lines) {
  /** @type {Map<string, { module: string, type: boolean, name: string }>} */
  const names = new Map()
  let end = 0
  const text = lines.join('\n')
  const re =
    /^import\s+(type\s+)?(?:(\w+)\s*,?\s*)?(?:\{([^}]*)\}|\*\s+as\s+(\w+))?\s*(?:from\s+)?'([^']+)'/gm
  for (const m of text.matchAll(re)) {
    end = Math.max(end, text.slice(0, m.index + m[0].length).split('\n').length)
    if (m[2]) names.set(m[2], { module: m[5] ?? '', type: !!m[1], name: 'default' })
    if (m[4]) names.set(m[4], { module: m[5] ?? '', type: !!m[1], name: '*' })
    for (const part of (m[3] ?? '').split(',')) {
      const p = /^\s*(type\s+)?(\w+)(?:\s+as\s+(\w+))?\s*$/.exec(part)
      if (p)
        names.set(p[3] ?? p[2] ?? '', {
          module: m[5] ?? '',
          type: !!(m[1] || p[1]),
          name: p[2] ?? '',
        })
    }
  }
  return { names, end }
}

const report = [`# Upstream ${base}..${upstream}\n`]
let placed = 0
let left = 0

for (const [file, folder] of MODULES) {
  if (!file || !folder || (only && !file.includes(only))) continue
  const before = show(base, file)
  const after = show(upstream, file)
  if (!before || !after) continue
  const hunks = hunksOf(file)
  if (hunks.length === 0) continue

  const names = readdirSync(folder).filter((n) => /\.ts$/.test(n) && !/\.test\.ts$/.test(n))
  /** @type {Map<string, string[]>} */
  const pool = new Map(
    names.map((n) => [n, readFileSync(path.join(folder, n), 'utf8').split('\n')]),
  )

  // Which part a class is, by the name the registry gives it.
  /** @type {Map<string, string>} */
  const partOf = new Map()
  const registry = (pool.get('parts.ts') ?? []).join('\n')
  const fileOfClass = new Map()
  for (const m of registry.matchAll(/import (?:type )?\{([^}]*)\} from '\.\/([\w-]+)'/g))
    for (const cls of (m[1] ?? '').split(',')) fileOfClass.set(cls.trim(), `${m[2]}.ts`)
  for (const m of registry.matchAll(/^ {2}readonly (\w+): (\w+)$/gm)) {
    const f = fileOfClass.get(m[2])
    if (f) partOf.set(f, m[1] ?? '')
  }
  const registryType = /export interface (\w+)/.exec(registry)?.[1] ?? ''

  // Where each member and each top-level name is defined here.
  /** @type {Map<string, Set<string>>} */
  const owners = new Map()
  /** @type {Map<string, string>} */
  const tops = new Map()
  /** @param {string} name @param {string} f */
  const own = (name, f) => owners.set(name, (owners.get(name) ?? new Set()).add(f))
  for (const [f, lines] of pool) {
    if (f === 'parts.ts') continue
    let inClass = false
    for (const line of lines) {
      const top = TOP.exec(line)
      if (top?.[1]) {
        tops.set(top[1], f)
        inClass = /\bclass\b/.test(line)
      } else if (/^\}/.test(line)) inClass = false
      const member = inClass ? DEFINES.exec(line)?.[1] : undefined
      if (member && member !== 'constructor') own(member, f)
    }
  }

  // Align the old upstream file with the parts: lines found once on both sides, then their
  // neighbors for as long as they agree.
  const keys = before.map(norm)
  /** @type {Map<string, number>} */
  const seen = new Map()
  for (const k of keys) seen.set(k, (seen.get(k) ?? 0) + 1)
  /** @type {Map<string, [string, number][]>} */
  const found = new Map()
  /** @type {Map<string, string[]>} */
  const normed = new Map()
  for (const [f, lines] of pool) {
    if (f === 'parts.ts') continue
    const ks = lines.map(norm)
    normed.set(f, ks)
    ks.forEach((k, i) => {
      if (k.length > 12) (found.get(k) ?? found.set(k, []).get(k))?.push([f, i])
    })
  }
  /** @type {([string, number] | undefined)[]} */
  const map = new Array(before.length)
  const { end: importEnd } = importsOf(before)
  /** @type {number[]} */
  const anchors = []
  keys.forEach((k, i) => {
    const hits = found.get(k)
    if (i >= importEnd && seen.get(k) === 1 && hits?.length === 1 && hits[0]) {
      map[i] = hits[0]
      anchors.push(i)
    }
  })
  for (const i of anchors) {
    const [f, p] = /** @type {[string, number]} */ (map[i])
    const ks = normed.get(f) ?? []
    for (const step of [1, -1]) {
      for (let d = step; ; d += step) {
        const k = keys[i + d]
        if (k === undefined || map[i + d] || ks[p + d] === undefined || ks[p + d] !== k) break
        map[i + d] = [f, p + d]
      }
    }
  }

  /** @type {{ hunk: Hunk, f: string, start: number, count: number, lines: string[] }[]} */
  const edits = []
  /** @type {{ hunk: Hunk, why: string }[]} */
  const rejects = []
  for (const hunk of hunks) {
    if (hunk.from + hunk.count <= importEnd) continue
    const prev = map[hunk.from - 1]
    const next = map[hunk.from + hunk.count]
    const removed = before.slice(hunk.from, hunk.from + hunk.count)
    if (hunk.count === 0) {
      if (prev && next && prev[0] === next[0] && next[1] === prev[1] + 1)
        edits.push({ hunk, f: prev[0], start: next[1], count: 0, lines: hunk.lines })
      // Between two methods that went to different parts: a new member stays with the one before.
      else if (prev && /^ {2}\}|^\}|^$/.test(before[hunk.from - 1] ?? ''))
        edits.push({ hunk, f: prev[0], start: prev[1] + 1, count: 0, lines: hunk.lines })
      else if (next && /^ {2}\S|^$/.test(before[hunk.from] ?? ''))
        edits.push({ hunk, f: next[0], start: next[1], count: 0, lines: hunk.lines })
      else rejects.push({ hunk, why: 'no place found' })
      continue
    }
    const first = map[hunk.from]
    const last = map[hunk.from + hunk.count - 1]
    const start = prev ? prev[1] + 1 : first?.[1]
    const stop = next ? next[1] : last ? last[1] + 1 : undefined
    const f = (prev ?? first ?? next)?.[0]
    const sameFile = [prev, next].every((p) => !p || p[0] === f)
    if (f && sameFile && start !== undefined && stop !== undefined && stop >= start) {
      const ours = (pool.get(f) ?? []).slice(start, stop)
      if (squash(ours) === squash(removed)) {
        edits.push({ hunk, f, start, count: stop - start, lines: hunk.lines })
        continue
      }
      rejects.push({ hunk, why: `changed here: ${folder}/${f}:${start + 1}-${stop}` })
      continue
    }
    if (first && last && first[0] === last[0] && last[1] - first[1] === hunk.count - 1)
      edits.push({ hunk, f: first[0], start: first[1], count: hunk.count, lines: hunk.lines })
    else
      rejects.push({ hunk, why: f ? `near ${folder}/${f}:${(start ?? 0) + 1}` : 'no place found' })
  }

  // New members and names belong to the part they landed in.
  for (const { f, lines } of edits)
    for (const line of lines) {
      const top = TOP.exec(line)?.[1]
      if (top && !tops.has(top)) tops.set(top, f)
      const member = /[({;=]|: /.test(line) ? DEFINES.exec(line)?.[1] : undefined
      if (
        member &&
        !owners.has(member) &&
        !/^ {2}(?:if|for|return|const|let|while|switch|throw|await)\b/.test(line)
      )
        own(member, f)
    }

  /** @type {Map<string, Set<string>>} */
  const needParts = new Map()
  /** @type {Set<string>} */
  const opened = new Set()
  const notes = new Set()
  /** @param {string} line @param {string} f */
  const point = (line, f) =>
    line.replace(/\bthis\.(\w+)/g, (all, name) => {
      if (name === 'deps' || name === 'core' || name === 'parts') return all
      const at = owners.get(name)
      if (!at) {
        notes.add(`\`this.${name}\` in ${f}: owner unknown`)
        return all
      }
      if (at.has(f)) return all
      const list = [...at]
      if (list.length > 1) notes.add(`\`this.${name}\` in ${f}: ${list.join(', ')} all have one`)
      const target = list[0] ?? ''
      opened.add(`${target}\0${name}`)
      if (target === 'core.ts') return `this.core.${name}`
      const part = partOf.get(target)
      if (!part) {
        notes.add(`\`this.${name}\` in ${f}: ${target} is no part`)
        return all
      }
      needParts.set(f, (needParts.get(f) ?? new Set()).add(part))
      return `this.parts.${part}.${name}`
    })

  const upstreamImports = importsOf(after).names
  /** @type {Map<string, Set<string>>} */
  const used = new Map()
  const touched = new Set()
  for (const edit of [...edits].sort((a, b) => b.start - a.start || b.hunk.from - a.hunk.from)) {
    const lines = pool.get(edit.f)
    if (!lines) continue
    const fresh = edit.lines.map((line) => point(line, edit.f))
    lines.splice(edit.start, edit.count, ...fresh)
    touched.add(edit.f)
    const words = used.get(edit.f) ?? new Set()
    for (const line of fresh)
      for (const m of line.replace(/\/\/.*$|^\s*\*.*$/, '').matchAll(/(?<![.\w])([A-Za-z_]\w*)/g))
        words.add(m[1])
    used.set(edit.f, words)
    placed++
  }

  // A member another part now calls cannot stay private.
  for (const item of opened) {
    const [f, name] = item.split('\0')
    const lines = pool.get(f ?? '')
    const i = lines?.findIndex((l) => new RegExp(`^ {2}private (?:\\w+ )*${name}\\b`).test(l)) ?? -1
    if (lines && i >= 0) {
      lines[i] = (lines[i] ?? '').replace('private ', '')
      touched.add(f)
    }
  }

  for (const f of touched) {
    const lines = pool.get(f)
    if (!lines) continue
    const { names: have, end } = importsOf(lines)
    /** @type {Map<string, string[]>} */
    const add = new Map()
    for (const word of used.get(f) ?? []) {
      if (have.has(word)) continue
      const local = tops.get(word)
      if (local === f) continue
      const up = upstreamImports.get(word)
      /** @type {string} */
      let module
      /** @type {boolean} */
      let type
      let name = word
      if (local) {
        module = `./${local.replace(/\.ts$/, '')}`
        const def = pool.get(local)?.find((l) => TOP.exec(l)?.[1] === word) ?? ''
        type = /\b(?:interface|type) \w+/.test(def)
        const i = pool.get(local)?.findIndex((l) => TOP.exec(l)?.[1] === word) ?? -1
        const target = pool.get(local)
        if (target && i >= 0 && !(target[i] ?? '').startsWith('export'))
          target[i] = `export ${target[i]}`
      } else if (up) {
        type = up.type
        name =
          up.name === word || up.name === 'default' || up.name === '*'
            ? word
            : `${up.name} as ${word}`
        if (up.name === 'default' || up.name === '*')
          notes.add(`${f} needs \`${word}\` (${up.name}) from ${up.module}`)
        module = up.module
        if (module.startsWith('.')) {
          const target = here(`${path.posix.join(path.posix.dirname(file), module)}.ts`)
          module = path.posix.relative(folder, target).replace(/\.ts$/, '')
          if (!module.startsWith('.')) module = `./${module}`
        }
      } else continue
      const key = `${type ? 'import type' : 'import'}|${module}`
      add.set(key, [...(add.get(key) ?? []), name])
    }
    const extra = [...add].map(([key, list]) => {
      const [how, module] = key.split('|')
      return `${how} { ${list.join(', ')} } from '${module}'`
    })
    if (extra.length) lines.splice(Math.max(end, 0), 0, ...extra)

    // The parts a constructor asks for.
    const need = needParts.get(f)
    if (need && registryType) {
      const text = lines.join('\n')
      const re = new RegExp(`Pick<\\s*${registryType},([^>]*)>`)
      const m = re.exec(text)
      if (m) {
        const list = new Set([...(m[1] ?? '').matchAll(/'(\w+)'/g)].map((x) => x[1]))
        for (const part of need) list.add(part)
        const union = [...list]
          .sort()
          .map((p) => `'${p}'`)
          .join(' | ')
        pool.set(f, text.replace(re, `Pick<${registryType}, ${union}>`).split('\n'))
      } else if (!text.includes(`parts: ${registryType}`))
        notes.add(`${f} has no \`parts\`, needs ${[...need].join(', ')}`)
    }
  }

  if (!dry) for (const [f, lines] of pool) writeFileSync(path.join(folder, f), lines.join('\n'))
  left += rejects.length
  console.log(`${file}: ${edits.length} hunks placed, ${rejects.length} left`)
  report.push(`\n## ${file}\n`)
  for (const note of notes) report.push(`- ${note}`)
  for (const { hunk, why } of rejects) {
    report.push(`\n### ${file}:${hunk.from + 1} (${why})\n\n\`\`\`diff`)
    for (const l of before.slice(Math.max(0, hunk.from - 4), hunk.from)) report.push(` ${l}`)
    for (const l of before.slice(hunk.from, hunk.from + hunk.count)) report.push(`-${l}`)
    for (const l of hunk.lines) report.push(`+${l}`)
    for (const l of before.slice(hunk.from + hunk.count, hunk.from + hunk.count + 4))
      report.push(` ${l}`)
    report.push('```')
  }
}

if (reportFile) writeFileSync(reportFile, `${report.join('\n')}\n`)
console.log(`${placed} placed, ${left} left`)
