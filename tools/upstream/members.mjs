// @ts-check
// Carries upstream Kettu's changes to the large files that this repository keeps split into parts,
// member by member: a method upstream changed and we did not is replaced in the part that has it, one
// both changed is merged as text, a new one goes beside the member before it, and one that upstream
// took out leaves its part. `this.x` is pointed at the part that owns x. A class upstream took out
// of a large file and builds in its constructor becomes one more part of ours.
//
//   node tools/upstream/members.mjs <base> <upstream> <report.md> [--only sessions]
//
// Run it in the middle of a merge. The report lists what needs a hand: constructors, members that
// moved out while ours differ, and members that have no single place here.

import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { format, git, itemsOf, MODULES, partFiles, show } from './split.mjs'
import { here, SHARED } from './paths.mjs'

const args = process.argv.slice(2)
const onlyAt = args.indexOf('--only')
const only = onlyAt < 0 ? null : args[onlyAt + 1]
const [base = '', upstream = '', reportFile = ''] = args.filter(
  (a, i) => !a.startsWith('--') && (onlyAt < 0 || i !== onlyAt + 1),
)
if (!reportFile) throw new Error('usage: members.mjs <base> <upstream> <report.md>')
const temp = mkdtempSync(path.join(os.tmpdir(), 'members-'))

/** @typedef {import('./split.mjs').Item} Item */
/** @typedef {{ file: string, item: Item }} Place */

const squash = (/** @type {string} */ s) =>
  s
    .replace(/\b(?:export|private|protected|public|override) /g, '')
    .replace(/\/\*[\s\S]*?\*\/|(?<!:)\/\/.*$/gm, '')
    .replace(/[\s;,()]+/g, '')
const words = (/** @type {string} */ s) => new Set(s.match(/\w+/g) ?? [])
/** @param {string} a @param {string} b */
const alike = (a, b) => {
  const x = words(a)
  const y = words(b)
  let both = 0
  for (const w of x) if (y.has(w)) both++
  return both / Math.max(1, x.size + y.size - both)
}
const keyOf = (/** @type {Item} */ i) => `${i.kind === 'overload' ? 'overload' : i.kind}:${i.name}`

// Files upstream added, to say where a member went.
const added = git(
  'diff',
  '--name-only',
  '--diff-filter=A',
  '-M40%',
  '-l30000',
  base,
  upstream,
  '--',
  'src',
)
  .split('\n')
  .filter((f) => /\.ts$/.test(f) && !/\.test\.ts$/.test(f))
/** @type {Map<string, { file: string, text: string, of: string | null }[]>} */
const homes = new Map()
for (const file of added)
  for (const i of itemsOf(show(upstream, file) ?? '')) {
    if (i.kind === 'class') continue
    const list = homes.get(i.name) ?? []
    list.push({ file, text: i.text, of: i.of })
    homes.set(i.name, list)
  }

const report = [`# Upstream ${base}..${upstream}, by member\n`]
const say = (/** @type {string} */ line) => report.push(line)
/** @param {string} title @param {string} a @param {string} b @param {string} la @param {string} lb */
function diffOf(title, a, b, la, lb) {
  writeFileSync(path.join(temp, 'a'), `${a}\n`)
  writeFileSync(path.join(temp, 'b'), `${b}\n`)
  let out
  try {
    out = execFileSync(
      'diff',
      ['-U4', '--label', la, '--label', lb, path.join(temp, 'a'), path.join(temp, 'b')],
      { encoding: 'utf8' },
    )
  } catch (error) {
    out = /** @type {{ stdout: string }} */ (error).stdout
  }
  say(`\n### ${title}\n\n\`\`\`diff\n${out}\`\`\``)
}

/** Formats a member as it stands in a class, without the modifiers that differ here. @param {string} text @param {boolean} member */
async function level(text, member) {
  const bare = unmark(text, member)
  try {
    if (!member) return (await format(bare)).trimEnd()
    const out = await format(`class A {\n${bare}\n}\n`)
    return out
      .replace(/^class A \{\n/, '')
      .replace(/\n\}\n$/, '')
      .replace(/^\n+/, '')
      .trimEnd()
  } catch {
    return bare
  }
}
const MARK =
  /^((?:\s*(?:\/\/[^\n]*|\/\*[\s\S]*?\*\/)\s*\n)*\s*)((?:export |private |protected |public )*)/
/** @param {string} text @param {boolean} member */
const unmark = (text, member) =>
  text.replace(MARK, (_, lead) => (member ? lead.replace(/ *$/, '  ') : lead))
/** @param {string} text */
const markOf = (text) => MARK.exec(text)?.[2] ?? ''
/** @param {string} text @param {string} mark */
const marked = (text, mark) => text.replace(MARK, (_, lead) => lead + mark)

const totals = { replaced: 0, merged: 0, conflicts: 0, added: 0, removed: 0, reported: 0 }

for (const file of added) {
  const target = here(file)
  if (
    /\/(?:sessions|host|agent-manager|session-tools|bots|engine|acp|client)\//.test(target) &&
    existsSync(target) &&
    !SHARED.has(target)
  )
    writeFileSync(target, show(upstream, file) ?? '')
}

for (const mod of MODULES) {
  if (only && mod.name !== only) continue
  const before = show(base, mod.file)
  const after = show(upstream, mod.file)
  if (!before || !after || before === after) continue
  const { folder } = mod
  const files = partFiles(folder, base)
  /** @type {Map<string, string>} */
  const texts = new Map(files.map((f) => [f, show('HEAD', `${folder}/${f}`) ?? '']))
  const items = new Map([...texts].map(([f, t]) => [f, itemsOf(t)]))
  const B = itemsOf(before)
  const U = itemsOf(after)
  const mainClass =
    B.filter((i) => i.kind === 'class').sort((a, b) => b.text.length - a.text.length)[0]?.name ?? ''

  // The name each part has in the registry.
  const registry = texts.get('parts.ts') ?? ''
  /** @type {Map<string, string>} */
  const partOf = new Map()
  /** @type {Map<string, string>} */
  const fileOfPart = new Map()
  const fileOfClass = new Map()
  for (const m of registry.matchAll(/import (?:type )?\{([^}]*)\} from '\.\/([\w-]+)'/g))
    for (const cls of (m[1] ?? '').split(','))
      fileOfClass.set(cls.trim().replace(/^type /, ''), `${m[2]}.ts`)
  for (const m of registry.matchAll(/^ {2}readonly (\w+): (\w+)$/gm)) {
    const f = fileOfClass.get(m[2])
    if (f) {
      partOf.set(f, m[1] ?? '')
      fileOfPart.set(m[1] ?? '', f)
    }
  }
  const registryType = /export interface (\w+)/.exec(registry)?.[1] ?? ''

  // Where each of upstream's members is here.
  /** @type {Map<string, Place[]>} */
  const ours = new Map()
  for (const [f, list] of items) {
    if (f === 'parts.ts') continue
    for (const item of list) {
      const k = keyOf(item)
      ours.set(k, [...(ours.get(k) ?? []), { file: f, item }])
    }
  }
  /** @type {Map<Item, Place>} */
  const placeOf = new Map()
  /** The file that owns `this.name` of the large class. @type {Map<string, string>} */
  const owner = new Map()
  /** @type {Map<string, string>} */
  const tops = new Map()
  for (const b of B) {
    if (b.kind === 'constructor') continue
    const list = (ours.get(keyOf(b)) ?? []).filter((p) => (b.of === null) === (p.item.of === null))
    const exact = b.of && b.of !== mainClass ? list.filter((p) => p.item.of === b.of) : list
    const best = exact
      .map((p) => ({
        p,
        score: squash(plainAll(p.item.text)) === squash(b.text) ? 2 : alike(p.item.text, b.text),
      }))
      .sort((x, y) => y.score - x.score)[0]
    if (!best || (b.kind === 'method' && best.score < 0.25)) continue
    placeOf.set(b, best.p)
    if (b.of === mainClass) owner.set(b.name, best.p.file)
    else if (!b.of) for (const n of b.name.split(',')) tops.set(n, best.p.file)
  }
  // A field here may be private under `_x` with a getter, or a parameter of a constructor.
  const names = new Set(
    B.filter((i) => i.of === mainClass).flatMap((i) =>
      i.kind === 'constructor'
        ? [...i.text.matchAll(/^ {4}(?:private |readonly |public )+(\w+)/gm)].map((m) => m[1] ?? '')
        : [i.name],
    ),
  )
  for (const u of U.filter((i) => i.of === mainClass)) names.add(u.name)
  for (const name of names) {
    if (owner.has(name) || ['deps', 'options'].includes(name)) continue
    const at = ['get:', 'field:'].flatMap((k) => ours.get(k + name) ?? []).filter((p) => p.item.of)
    const param = [...texts].find(
      ([f, text]) =>
        f === 'core.ts' && new RegExp(`^ {4}(?:private |readonly )+${name}:`, 'm').test(text),
    )
    const f = (at.find((p) => p.file === 'core.ts') ?? at[0])?.file ?? param?.[0]
    if (f) owner.set(name, f)
  }
  /** @param {string} text */
  function plainAll(text) {
    return text
      .replace(/\bthis\._(?=\w)/g, 'this.')
      .replace(/\bthis\s*\.(?:core|parts\s*\.\s*\w+)\s*\./g, 'this.')
  }
  /** Drops `core.` and `parts.x.` where the member is upstream's and lives there. @param {string} text */
  const joined = (text) =>
    text
      .replace(/\bthis\.(_\w+)/g, (all, name) => (owner.has(name) ? all : `this.${name.slice(1)}`))
      .replace(/\bthis\.([\w.]+)/g, (all, x) => {
        const name = Object.entries(mod.alias ?? {}).find(
          ([, to]) => x === to || x.startsWith(`${to}.`),
        )
        return name ? `this.${name[0]}${x.slice(name[1].length)}` : all
      })
      .replace(/\bthis(\s*)\.core(\s*)\.(\s*)(\w+)/g, (all, a, _b, _c, name) =>
        owner.get(name) === 'core.ts' ? `this${a}.${name}` : all,
      )
      .replace(/\bthis(\s*)\.parts(\s*)\.(\w+)(\s*)\.(\w+)/g, (all, a, _b, part, d, name) =>
        owner.get(name) === fileOfPart.get(part) ? `this${a || d}.${name}` : all,
      )

  // Classes upstream builds now: `this.x = new X(...)`, or a field with that value.
  /** @type {{ name: string, cls: string, text: string }[]} */
  const built = []
  const known = new Set(B.filter((i) => i.of === mainClass).map((i) => i.name))
  const imports = importsOf(after)
  /** @param {string} name @param {string} rest */
  const build = (name, rest) => {
    const cls = /^new (\w+)\(/.exec(rest)?.[1] ?? ''
    if (mod.inPlace || known.has(name) || !imports.has(cls)) return false
    built.push({ name, cls, text: rest })
    return true
  }
  const extracted = new Set()
  for (const u of U) {
    if (u.of !== mainClass) continue
    if (u.kind === 'field') {
      const m = /=\s*(new \w+\([\s\S]*)$/.exec(u.text)
      if (m && build(u.name, m[1] ?? '')) extracted.add(u.name)
    } else if (u.kind === 'constructor')
      for (const m of u.text.matchAll(
        /^ {4}this\.(\w+) = (new \w+\((?:.*\)$|[\s\S]*?^ {4}[}\]]?\)$))/gm,
      ))
        if (build(m[1] ?? '', m[2] ?? '')) extracted.add(m[1])
  }

  // Follow every item of the new file.
  /** @type {Map<string, { item: Item, text: string | null, mark: string }[]>} */
  const edits = new Map()
  /** @type {Map<string, { after: Item | null, of: string | null, text: string, name: string }[]>} */
  const inserts = new Map()
  const uByKey = new Map(U.map((i) => [`${i.of}|${keyOf(i)}`, i]))
  const bByKey = new Map(B.map((i) => [`${i.of}|${keyOf(i)}`, i]))
  const loud = []
  let last = /** @type {Place | null} */ (null)
  for (const u of U) {
    if (u.kind === 'class' || u.kind === 'constructor' || u.kind === 'other') continue
    const b = bByKey.get(`${u.of}|${keyOf(u)}`)
    if (b) {
      const p = placeOf.get(b)
      if (p && (u.of === mainClass || !u.of)) last = p
      continue
    }
    if (extracted.has(u.name) && u.of === mainClass) continue
    if (!last) {
      say(`- \`${u.name}\` is new and has no neighbor here`)
      continue
    }
    // A new name at the top goes with the last top name, a new member with the last member.
    const near = [...placeOf.entries()].filter(([x]) => (x.of === null) === (u.of === null))
    const pos = U.indexOf(u)
    let place = null
    for (let i = pos - 1; i >= 0 && !place; i--) {
      const prev = U[i]
      if (!prev || (prev.of === null) !== (u.of === null) || prev.kind === 'class') continue
      const pb = bByKey.get(`${prev.of}|${keyOf(prev)}`)
      place = (pb && placeOf.get(pb)) || null
    }
    place ??= near[0]?.[1] ?? last
    if (u.of && u.of !== mainClass && place.item.of !== u.of) {
      loud.push(`- \`${u.of}.${u.name}\` is new and its class is not here`)
      continue
    }
    if (u.of === mainClass) owner.set(u.name, place.file)
    else if (!u.of) for (const n of u.name.split(',')) tops.set(n, place.file)
    const list = inserts.get(place.file) ?? []
    list.push({ after: place.item, of: u.of, text: u.text, name: u.name })
    inserts.set(place.file, list)
    totals.added++
  }

  /** @type {Set<string>} */
  const opened = new Set()
  const unknown = new Map()
  const partNames = new Set(extracted)
  /** Points `this.x` at the part that owns it. @param {string} text @param {string} f */
  const point = (text, f) =>
    text.replace(/\bthis(\s*)\.(\w+)/g, (all, gap, name) => {
      if (['deps', 'core', 'parts', 'options'].includes(name)) return all
      const alias = mod.alias?.[name]
      if (alias) return `this${gap}.${alias}`
      if (partNames.has(name)) return `this${gap}.parts.${newPart(name)}`
      const at = owner.get(name)
      if (!at) {
        unknown.set(name, (unknown.get(name) ?? new Set()).add(f))
        return all
      }
      if (at === f) return all
      opened.add(`${at}\0${name}`)
      if (at === 'core.ts') return `this${gap}.core.${name}`
      const part = partOf.get(at)
      if (!part) {
        unknown.set(name, (unknown.get(name) ?? new Set()).add(`${f} (in ${at})`))
        return all
      }
      return `this${gap}.parts.${part}.${name}`
    })
  /** A class of upstream's may be built under a name one of our parts has. @param {string} name */
  const newPart = (name) => (fileOfPart.has(name) ? `${name}Unit` : name)

  for (const b of B) {
    if (b.kind === 'class' || b.kind === 'other' || b.kind === 'constructor') continue
    const u = uByKey.get(`${b.of}|${keyOf(b)}`)
    if (u && squash(u.text) === squash(b.text) && u.text === b.text) continue
    const p = placeOf.get(b)
    const secondary = b.of !== null && b.of !== mainClass
    if (!p) {
      totals.reported++
      if (u)
        diffOf(
          `${b.of ?? ''}.${b.name} has no single place here`,
          b.text,
          u.text,
          'base',
          'upstream',
        )
      else say(`\n### ${b.of ?? ''}.${b.name} left upstream's file and has no single place here`)
      continue
    }
    const { file, item } = p
    const route = (/** @type {string} */ t) => (secondary ? t : point(t, file))
    const mine = secondary ? item.text : joined(item.text)
    const same = squash(mine) === squash(b.text)
    const list = edits.get(file) ?? []
    edits.set(file, list)
    if (!u) {
      const goes = (homes.get(b.name) ?? []).sort(
        (x, y) => alike(y.text, b.text) - alike(x.text, b.text),
      )[0]
      const target = goes && !goes.of && !b.of ? here(goes.file) : ''
      if (!same && target && existsSync(target)) {
        const text = readFileSync(target, 'utf8')
        const [o, was, now] = await Promise.all(
          [mine, b.text, goes?.text ?? ''].map((t) => level(t, false)),
        )
        const { merged, clean } = mergeText(o ?? '', was ?? '', now ?? '')
        const at = text.indexOf(goes?.text ?? '\0')
        if (at >= 0) {
          writeFileSync(
            target,
            text.slice(0, at) +
              marked(merged, markOf(goes?.text ?? '')) +
              text.slice(at + (goes?.text.length ?? 0)),
          )
          if (!clean) loud.push(`- conflict in ${target}: \`${b.name}\``)
        } else loud.push(`- \`${b.name}\` differs here and is not found in ${target}`)
      } else if (!same) {
        totals.reported++
        diffOf(
          `${file} ${b.name} differs here and left upstream's file${goes ? `, now in ${goes.file}` : ''}`,
          await level(b.text, !!b.of),
          await level(mine, !!b.of),
          'base',
          'ours',
        )
      }
      list.push({ item, text: null, mark: '' })
      totals.removed++
      continue
    }
    if (same) {
      list.push({ item, text: route(unmark(u.text, !!b.of)), mark: markOf(item.text) })
      totals.replaced++
      continue
    }
    const three = await Promise.all([mine, b.text, u.text].map((t) => level(t, !!b.of)))
    if (squash(three[1] ?? '') === squash(three[2] ?? '')) continue
    const { merged, clean } = mergeText(three[0] ?? '', three[1] ?? '', three[2] ?? '')
    if (clean) totals.merged++
    else {
      totals.conflicts++
      loud.push(`- conflict in ${file}: \`${b.name}\``)
    }
    list.push({ item, text: route(merged), mark: markOf(item.text) })
  }
  // The constructor of the large class is spread over our parts, so it is followed by line below.
  let ctor = /** @type {[string, string] | null} */ (null)
  for (const b of B.filter((i) => i.kind === 'constructor')) {
    const u = uByKey.get(`${b.of}|${keyOf(b)}`)
    if (!u || u.text === b.text) continue
    if (b.of !== mainClass) {
      const place = (ours.get('constructor:constructor') ?? []).find((p) => p.item.of === b.of)
      if (place && squash(place.item.text) === squash(b.text)) {
        edits.set(place.file, [
          ...(edits.get(place.file) ?? []),
          { item: place.item, text: u.text, mark: '' },
        ])
        continue
      }
    }
    if (b.of === mainClass) ctor = [b.text, u.text]
    else {
      totals.reported++
      diffOf(`constructor of ${b.of}`, b.text, u.text, 'base', 'upstream')
    }
  }
  for (const u of U.filter((i) => i.kind === 'class' && !bByKey.has(`null|class:${i.name}`)))
    loud.push(`- class \`${u.name}\` is new in upstream's file`)

  // Write the parts.
  /** @type {Map<string, string>} */
  const out = new Map()
  for (const [f, text] of texts) {
    /** @type {{ from: number, to: number, text: string }[]} */
    const cuts = []
    for (const e of edits.get(f) ?? []) {
      if (e.text !== null)
        cuts.push({
          from: e.item.from,
          to: e.item.to,
          text: marked(e.text, e.mark).replace(/^\s+/, ''),
        })
      else {
        // The blank lines before it go too.
        let from = e.item.from
        while (/\s/.test(text[from - 1] ?? '')) from--
        cuts.push({ from, to: e.item.to, text: '' })
      }
    }
    const seen = new Map()
    for (const add of inserts.get(f) ?? []) {
      const at = add.after?.to ?? text.length
      const list = seen.get(at) ?? []
      const body =
        add.of && add.of !== mainClass ? add.text : add.of ? point(add.text, f) : add.text
      list.push(add.of ? `\n\n  ${body.trimStart()}` : `\n\n${body}`)
      seen.set(at, list)
    }
    let result = text
    const all = [
      ...cuts,
      ...[...seen].map(([at, list]) => ({ from: at, to: at, text: list.join('') })),
    ]
    // At one offset the insertion goes after what ends there.
    for (const c of all.sort((a, b) => b.from - a.from || b.to - a.to))
      result = result.slice(0, c.from) + c.text + result.slice(c.to)
    out.set(f, result)
  }
  // A member another part now uses cannot stay private.
  for (const key of opened) {
    const [f = '', name] = key.split('\0')
    const text = out.get(f)
    if (text)
      out.set(
        f,
        text.replace(
          new RegExp(`^( {2})private ((?:(?:readonly|async|static) )*\\*?${name}\\b)`, 'm'),
          '$1$2',
        ),
      )
  }

  if (ctor) {
    // What the registry builds is not built twice.
    const now = ctor[1].replace(
      /(?:^ {4}\/\/.*\n)*^ {4}this\.(\w+) = new \w+\((?:.*\)\n|[\s\S]*?^ {4}[}\]]?\)\n)/gm,
      (all, name) => (extracted.has(name) ? '' : all),
    )
    const { placed, rejects } = byLine(ctor[0].split('\n'), now.split('\n'), out, point)
    totals.replaced += placed
    totals.reported += rejects.length
    for (const { why, a, b: lines, lead, tail } of rejects)
      say(
        `\n### ${mainClass}'s constructor (${why})\n\n\`\`\`diff\n${[...lead.map((l) => ` ${l}`), ...a.map((l) => `-${l}`), ...lines.map((l) => `+${l}`), ...tail.map((l) => ` ${l}`)].join('\n')}\n\`\`\``,
      )
    for (const key of opened) {
      const [f = '', name] = key.split('\0')
      const text = out.get(f)
      if (text)
        out.set(
          f,
          text.replace(
            new RegExp(`^( {2})private ((?:(?:readonly|async|static) )*\\*?${name}\\b)`, 'm'),
            '$1$2',
          ),
        )
    }
  }

  // The classes upstream took out join the registry, after our parts exist.
  if (built.length && registry) {
    let text = out.get('parts.ts') ?? registry
    const folderOf = (/** @type {string} */ spec) => {
      const target = here(`${path.posix.join(path.posix.dirname(mod.file), spec)}.ts`)
      const rel = path.posix.relative(folder, target).replace(/\.ts$/, '')
      return rel.startsWith('.') ? rel : `./${rel}`
    }
    const lines = built.map(({ name, text: value }) => {
      const code = value.replace(/\bthis\.(\w+)/g, (all, x) => {
        if (x === 'deps') return 'deps'
        if (partNames.has(x)) return `parts.${newPart(x)}`
        const at = owner.get(x)
        if (!at) return all
        opened.add(`${at}\0${x}`)
        return at === 'core.ts' ? `core.${x}` : `parts.${partOf.get(at) ?? `?${at}`}.${x}`
      })
      return `    ${newPart(name)}: ${code},`
    })
    const at = text.lastIndexOf('return {')
    text = `${text.slice(0, at)}/* UPSTREAM\n${lines.join('\n').replace(/\*\//g, '* /')}\nUPSTREAM */\n  ${text.slice(at)}`
    text = text.replace(
      /(export interface \w+ \{\n)/,
      (all) => `${all}${built.map((x) => `  readonly ${newPart(x.name)}: ${x.cls}\n`).join('')}`,
    )
    const add = built.map(
      (x) => `import { ${x.cls} } from '${folderOf(imports.get(x.cls)?.module ?? '')}'`,
    )
    text = text.replace(/^import /m, `${add.join('\n')}\nimport `)
    out.set('parts.ts', text)
    for (const key of opened) {
      const [f = '', name] = key.split('\0')
      const t = out.get(f)
      if (t)
        out.set(
          f,
          t.replace(
            new RegExp(`^( {2})private ((?:(?:readonly|async|static) )*\\*?${name}\\b)`, 'm'),
            '$1$2',
          ),
        )
    }
  }

  for (const [f, text] of out) {
    const file = path.posix.join(folder, f)
    if (!SHARED.has(file)) {
      if (text !== texts.get(f)) writeFileSync(file, text)
      continue
    }
    // Upstream now has a file of this name for the same names: theirs, then what of ours is left.
    const theirs = show(upstream, file.replace('src/backend/', 'src/')) ?? ''
    const old = new Map(B.map((i) => [`${i.of}|${i.name}`, squash(i.text)]))
    const there = new Set(itemsOf(theirs).map((i) => i.name))
    const rest = itemsOf(text).filter(
      (i) => !i.of && !(there.has(i.name) && old.get(`null|${i.name}`) === squash(i.text)),
    )
    const has = new Set(itemsOf(theirs).map((i) => i.name))
    for (const i of rest) if (has.has(i.name)) loud.push(`- \`${i.name}\` is in ${file} twice`)
    const head = (text.match(/^import [\s\S]*?from '[^']+'$/gm) ?? []).join('\n')
    writeFileSync(file, `${head}\n${theirs}\n${rest.map((i) => i.text).join('\n\n')}\n`)
  }
  say(`\n## ${mod.name}: ${built.length} new parts (${built.map((x) => x.name).join(', ')})\n`)
  report.push(...loud)
  for (const [name, set] of unknown)
    say(`- \`this.${name}\` has no owner, in ${[...set].join(', ')}`)
  void registryType
  void existsSync
  console.log(mod.name, JSON.stringify(totals))
}

/**
 * Places the changes between two versions of a text whose lines are spread over our parts: a line
 * found once on both sides holds its neighbors, and a change goes between the lines around it.
 * @param {string[]} before @param {string[]} after @param {Map<string, string>} out
 * @param {(text: string, f: string) => string} point
 */
function byLine(before, after, out, point) {
  const norm = (/** @type {string} */ line) =>
    line
      .trim()
      .replace(/\bthis\.(?:core|parts\.\w+)\./g, 'this.')
      .replace(/\bthis\._(?=\w)/g, 'this.')
  const pool = new Map(
    [...out].filter(([f]) => f !== 'parts.ts').map(([f, t]) => [f, t.split('\n')]),
  )
  const keys = before.map(norm)
  const count = new Map()
  for (const k of keys) count.set(k, (count.get(k) ?? 0) + 1)
  /** @type {Map<string, [string, number][]>} */
  const found = new Map()
  const normed = new Map()
  for (const [f, lines] of pool) {
    const ks = lines.map(norm)
    normed.set(f, ks)
    ks.forEach((k, i) => {
      if (k.length > 12) found.set(k, [...(found.get(k) ?? []), [f, i]])
    })
  }
  /** @type {([string, number] | undefined)[]} */
  const map = new Array(before.length)
  const anchors = keys.flatMap((k, i) => {
    const hits = found.get(k)
    if (count.get(k) !== 1 || hits?.length !== 1) return []
    map[i] = hits[0]
    return [i]
  })
  for (const i of anchors) {
    const [f, p] = map[i] ?? ['', 0]
    const ks = normed.get(f) ?? []
    for (const step of [1, -1])
      for (
        let d = step;
        keys[i + d] !== undefined && !map[i + d] && ks[p + d] === keys[i + d];
        d += step
      )
        map[i + d] = [f, p + d]
  }
  writeFileSync(path.join(temp, 'a'), `${before.join('\n')}\n`)
  writeFileSync(path.join(temp, 'b'), `${after.join('\n')}\n`)
  let diff
  try {
    diff = execFileSync(
      'git',
      ['diff', '--no-index', '-U0', '--patience', path.join(temp, 'a'), path.join(temp, 'b')],
      { encoding: 'utf8' },
    )
  } catch (error) {
    diff = /** @type {{ stdout: string }} */ (error).stdout
  }
  /** @type {{ from: number, count: number, lines: string[] }[]} */
  const hunks = []
  for (const line of diff.split('\n')) {
    const head = /^@@ -(\d+)(?:,(\d+))? \+/.exec(line)
    if (head) {
      const n = head[2] === undefined ? 1 : Number(head[2])
      hunks.push({ from: Number(head[1]) - (n ? 1 : 0), count: n, lines: [] })
    } else if (hunks.length && line.startsWith('+')) hunks.at(-1)?.lines.push(line.slice(1))
  }
  const edits = []
  const rejects = []
  const tight = (/** @type {string[]} */ lines) =>
    lines
      .map(norm)
      .join('')
      .replace(/\s+/g, '')
      .replace(/,([)\]}])/g, '$1')
  for (const h of hunks) {
    const prev = map[h.from - 1]
    const next = map[h.from + h.count]
    const a = before.slice(h.from, h.from + h.count)
    const start = prev ? prev[1] + 1 : map[h.from]?.[1]
    const f = (prev ?? map[h.from] ?? next)?.[0]
    const end =
      next && next[0] === f
        ? next[1]
        : map[h.from + h.count - 1]?.[0] === f
          ? (map[h.from + h.count - 1]?.[1] ?? 0) + 1
          : start === undefined
            ? undefined
            : start + h.count
    let why = 'no place found'
    if (f && start !== undefined && end !== undefined && end >= start) {
      const mine = (pool.get(f) ?? []).slice(
        start,
        h.count === 0 && !(next && next[0] === f && next[1] === start) ? start : end,
      )
      if (tight(mine) === tight(a)) {
        edits.push({ f, start, count: mine.length, lines: h.lines })
        continue
      }
      why = `changed here, ${f}:${start + 1}`
    }
    rejects.push({
      why,
      a,
      b: h.lines,
      lead: before.slice(Math.max(0, h.from - 4), h.from),
      tail: before.slice(h.from + h.count, h.from + h.count + 3),
    })
  }
  for (const e of edits.sort((x, y) => y.start - x.start))
    pool.get(e.f)?.splice(e.start, e.count, ...e.lines.map((l) => point(l, e.f)))
  for (const f of new Set(edits.map((e) => e.f))) out.set(f, (pool.get(f) ?? []).join('\n'))
  return { placed: edits.length, rejects }
}

/** @param {string} mine @param {string} was @param {string} now */
function mergeText(mine, was, now) {
  const names = ['0', '1', '2'].map((n) => path.join(temp, n))
  ;[mine, was, now].forEach((t, i) => writeFileSync(names[i] ?? '', `${t}\n`))
  const argv = [
    'merge-file',
    '-p',
    '--diff3',
    '-L',
    'ours',
    '-L',
    'base',
    '-L',
    'upstream',
    ...names,
  ]
  try {
    const merged = execFileSync('git', argv, { encoding: 'utf8', maxBuffer: 1 << 28 })
    return { merged: merged.replace(/\n$/, ''), clean: true }
  } catch (error) {
    const { stdout } = /** @type {{ stdout: string }} */ (error)
    return { merged: stdout.replace(/\n$/, ''), clean: false }
  }
}

/** Names a file imports. @param {string} text */
function importsOf(text) {
  /** @type {Map<string, { module: string, type: boolean, name: string }>} */
  const names = new Map()
  for (const m of text.matchAll(
    /^import\s+(type\s+)?(?:(\w+)\s*,?\s*)?(?:\{([^}]*)\}|\*\s+as\s+(\w+))?\s*(?:from\s+)?'([^']+)'/gm,
  )) {
    const module = m[5] ?? ''
    if (m[2]) names.set(m[2], { module, type: !!m[1], name: 'default' })
    if (m[4]) names.set(m[4], { module, type: !!m[1], name: '*' })
    for (const part of (m[3] ?? '').split(',')) {
      const p = /^\s*(type\s+)?(\w+)(?:\s+as\s+(\w+))?\s*$/.exec(part)
      if (p) names.set(p[3] ?? p[2] ?? '', { module, type: !!(m[1] || p[1]), name: p[2] ?? '' })
    }
  }
  return names
}
writeFileSync(reportFile, `${report.join('\n')}\n`)
console.log(readFileSync(reportFile, 'utf8').split('\n').length, 'lines of report')
